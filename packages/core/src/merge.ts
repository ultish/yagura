import type { RunContext } from "./agent.js";
import { mergeMessage, pullRequestBody } from "./audit.js";
import { setAutoMergeWaiting } from "./automerge.js";
import { commitBaseMerge, mergeWithBase, mergeWithoutForge } from "./branch.js";
import { resolveSetting } from "./config.js";
import { isDropped, merging } from "./drop.js";
import type { Sha, Unit, UnitId } from "./domain.js";
import { awaitsCi, confirmCi } from "./ci.js";
import type { ForgeAdapter } from "./forge.js";
import { ciState, forgeFor, getMergeRequest, recordMergeStatus, setMergeState } from "./forge.js";
import { gateResolved } from "./gates.js";
import { noteDecisionLimit, pendingWake, recordNewComments } from "./lead.js";
import { unreadNotes } from "./notes.js";
import { ensureMirror, git, remoteBranch, resolveRef } from "./git.js";
import { layout } from "./paths.js";
import type { WorkerRound } from "./resume.js";
import {
  addGate,
  getProject,
  getRepo,
  getUnit,
  listGates,
  listProjects,
  listUnits,
  now,
  recordEvent,
  cancelOpenGates,
  setApprovedSha,
  setMergedSha,
  transitionUnit,
  type Db,
  unitBase,
} from "./store.js";

const author = (db: Db, unit: Unit) => {
  const at = { projectId: unit.projectId, repoId: unit.repoId ?? undefined };
  return { name: resolveSetting(db, "git.author_name", at).value, email: resolveSetting(db, "git.author_email", at).value };
};

// How long after a head is pushed or approved its CI may take to show up on the forge.
const CI_START_MS = 5 * 60_000;

const headSince = (db: Db, unit: Unit) => {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM events WHERE unit_id = ? AND type IN ('unit.state', 'unit.base_merged')").get(unit.id) as {
    ts: string;
  };
  return Date.parse(row.ts);
};

// Keeps an open unit's branch merging with its base: a clean merge becomes a commit on the branch (and, on an approved branch, the
// approval moves to it: yagura vouches for a merge it made cleanly), a conflict sends the unit back to its worker.
export async function syncWithBase(ctx: RunContext, unitId: UnitId): Promise<"current" | "merged-base" | "conflict"> {
  const { db, boot } = ctx;
  const unit = getUnit(db, unitId);
  const repo = getRepo(db, unit.repoId!);
  const mirror = layout(boot).mirror(repo.id);
  const base = unitBase(db, unit);
  await ensureMirror(repo.url, mirror, base);
  const head = await resolveRef(mirror, `refs/heads/${unit.branch!}`);
  const merge = await mergeWithBase(mirror, head, await remoteBranch(mirror, repo.id, base));
  if (merge.kind === "current") return "current";
  if (merge.kind === "conflict") {
    transitionUnit(db, unit.id, "building", { round: { kind: "conflict", base, baseSha: merge.base, files: merge.files } satisfies WorkerRound });
    return "conflict";
  }
  const merged = await commitBaseMerge(mirror, unit.branch!, merge, `Merge ${base} into ${unit.branch}`, author(db, unit));
  if (unit.approvedSha === head) setApprovedSha(db, unit.id, merged);
  db.prepare("UPDATE merge_requests SET head_sha = ?, base_sha = ? WHERE unit_id = ?").run(merged, merge.base, unit.id);
  recordEvent(db, "unit.base_merged", { projectId: unit.projectId, unitId: unit.id }, { base: merge.base, head: merged });
  return "merged-base";
}

// The open units that build on a base: after a merge into it, or when it moved outside yagura, each is checked against it.
export function unitsOnBase(db: Db, repoId: string, base: string): Unit[] {
  return listProjects(db)
    .flatMap((p) => listUnits(db, p.id))
    .filter((u) => u.repoId === repoId && u.branch && ["judging", "ready"].includes(u.state) && unitBase(db, u) === base);
}

function finishMerged(db: Db, unit: Unit, sha: Sha): void {
  setMergedSha(db, unit.id, sha);
  db.prepare("UPDATE merge_requests SET state = 'merged' WHERE unit_id = ?").run(unit.id);
  transitionUnit(db, unit.id, "merged", { sha });
  if (unit.autoMergeAt) {
    db.prepare("UPDATE units SET auto_merge_waiting = NULL WHERE id = ?").run(unit.id);
    for (const g of listGates(db, unit.projectId, "open")) {
      if (g.unitId !== unit.id || g.kind !== "land") continue;
      db.prepare("UPDATE gates SET state = 'cancelled', resolved_at = ? WHERE id = ?").run(now(), g.id);
      recordEvent(
        db,
        "gate.cancelled",
        { projectId: unit.projectId, unitId: unit.id },
        { gate: g.id, kind: g.kind, by: "yagura", reason: "the developer's auto-merge merged the unit" },
      );
    }
  }
}

// The forge refused the merge: why is on the unit page and in the events, once per reason, not once per poll.
async function recordRefusal(db: Db, forge: ForgeAdapter, number: number, unit: Unit, error: unknown): Promise<void> {
  const status = await forge.status(number).catch(() => null);
  if (status) recordMergeStatus(db, unit.id, status);
  const said = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  const reason = status?.blocker ?? said;
  const last = db.prepare("SELECT data_json FROM events WHERE unit_id = ? AND type = 'merge.refused' ORDER BY id DESC LIMIT 1").get(unit.id) as
    { data_json: string } | undefined;
  if (last && (JSON.parse(last.data_json) as { reason?: string }).reason === reason) return;
  recordEvent(db, "merge.refused", { projectId: unit.projectId, unitId: unit.id }, { reason, error: said });
}

// A request recorded closed may still be merged later (GitLab's Set to Auto-merge lands after the pipeline); when the forge says so,
// the unit that was stuck over it is merged.
export async function recheckClosed(ctx: RunContext, unitId: UnitId): Promise<{ repoId: string; base: string } | null> {
  const { db } = ctx;
  const unit = getUnit(db, unitId);
  const mr = getMergeRequest(db, unitId);
  if (!mr || mr.state !== "closed" || unit.state !== "stuck" || !unit.repoId) return null;
  const forge = forgeFor(db, getRepo(db, unit.repoId));
  if (!forge) return null;
  const status = await forge.status(mr.number);
  if (status.state !== "merged") return null;
  recordMergeStatus(db, unitId, status);
  finishMerged(db, unit, status.mergedSha!);
  recordEvent(db, "pr.merged", { projectId: unit.projectId, unitId }, { url: mr.url, after: "closed" });
  return { repoId: unit.repoId, base: unitBase(db, unit) };
}

// What a ready unit waits for, checked at the forge poll rate: its head still the approved one, CI passed on it, the base merged
// in, and the developer's go when the project asks for it; then yagura merges it with a merge commit. Returns the merged base.
export async function checkReady(ctx: RunContext, unitId: UnitId): Promise<{ repoId: string; base: string } | null> {
  const { db, boot } = ctx;
  const unit = getUnit(db, unitId);
  if (unit.state !== "ready") return null;
  const repo = getRepo(db, unit.repoId!);
  const project = getProject(db, unit.projectId);
  const forge = forgeFor(db, repo);
  const mr = getMergeRequest(db, unit.id);
  const mirror = layout(boot).mirror(repo.id);
  const refs = { projectId: project.id, unitId: unit.id };
  await ensureMirror(repo.url, mirror, unitBase(db, unit));

  const auto = unit.autoMergeAt !== null;
  const hold = (why: string): null => {
    if (auto) setAutoMergeWaiting(db, unit.id, why);
    return null;
  };
  let head = await resolveRef(mirror, `refs/heads/${unit.branch!}`);
  if (forge && mr) {
    const status = await forge.status(mr.number);
    if (isDropped(db, unit.id)) return null;
    recordMergeStatus(db, unit.id, status);
    if (status.state === "merged") {
      finishMerged(db, unit, status.mergedSha!);
      return { repoId: repo.id, base: unitBase(db, unit) };
    }
    if (status.state === "closed") {
      setMergeState(db, unit.id, "closed", project.id, { url: mr.url });
      transitionUnit(db, unit.id, "stuck", { reason: `its ${mr.url} was closed on the forge` });
      return null;
    }
    // Comments wait for the unit lead before anything merges.
    recordNewComments(db, unit, await forge.threads(mr.number));
    if (pendingWake(db, unit)) return hold("a new review comment waits for the unit lead");
    const open = auto ? (await forge.threads(mr.number)).filter((t) => !t.resolved).length : 0;
    if (open) return hold(`${open} review thread${open === 1 ? " is" : "s are"} still open`);
    await noteDecisionLimit(db, unit, forge, mr.number);
    // A ready unit's pull request is out of draft; marking it again converges when an earlier mark was lost.
    if (status.draft) await forge.markReady(mr.number);
    head = status.headSha;
    const conditional = awaitsCi(db, unit);
    if (head === unit.approvedSha && status.pending.length) return hold(`the pipeline is still running: ${status.pending.join(", ")}`);
    if (head === unit.approvedSha && status.failing.length) {
      const reran = db.prepare("SELECT 1 FROM events WHERE unit_id = ? AND type = 'ci.rerun' AND json_extract(data_json, '$.head') = ?").get(unit.id, head);
      if (reran && conditional) {
        const sent = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE unit_id = ? AND type = 'ci.sent_back'").get(unit.id) as { n: number }).n;
        if (sent < resolveSetting(db, "judge.max_rounds", { projectId: project.id, repoId: repo.id }).value) {
          const failed = await forge.failedRuns(head);
          const jobs = failed.length ? failed.map(({ name, log }) => ({ name, log })) : status.failing.map((name) => ({ name, log: "(no log)" }));
          recordEvent(db, "ci.sent_back", refs, { head, failing: status.failing });
          transitionUnit(db, unit.id, "building", { round: { kind: "ci", head, jobs } satisfies WorkerRound });
          return null;
        }
      }
      if (reran) {
        transitionUnit(db, unit.id, "stuck", { reason: `CI failed twice on ${head.slice(0, 10)}: ${status.failing.join(", ")}`, trigger: "ci-failed" });
        return null;
      }
      for (const run of await forge.failedRuns(head)) await forge.rerunFailed(run.id);
      recordEvent(db, "ci.rerun", refs, { head, failing: status.failing });
      return hold(`the pipeline failed: ${status.failing.join(", ")}; it was run again`);
    }
    if (conditional && head === unit.approvedSha) {
      const ci = ciState(status.checks);
      if (ci === "passed") confirmCi(db, unit, head);
      else if (Date.now() - headSince(db, unit) < CI_START_MS) return hold("the judge approved on condition that CI passes, and CI has not reported yet");
      else {
        const what = ci === "none" ? "no CI ran" : "CI ended without a result";
        transitionUnit(db, unit.id, "judging", { reason: `the judge approved on condition that CI passes, but ${what} on ${head.slice(0, 10)}` });
        return null;
      }
    }
  }
  if (unreadNotes(db, unit).length) return hold("a developer note has not reached a judge yet");
  if (head !== unit.approvedSha) {
    transitionUnit(db, unit.id, "judging", { reason: `the branch moved past the approved head ${unit.approvedSha?.slice(0, 10)} to ${head.slice(0, 10)}` });
    return null;
  }
  if (isDropped(db, unit.id)) return null;
  if ((await syncWithBase(ctx, unit.id)) !== "current") return hold("the base moved and was merged into the branch; it is checked again");
  const base = unitBase(db, unit);
  const [headTree, baseTree] = await Promise.all([head, `refs/remotes/origin/${base}`].map((ref) => git(["rev-parse", `${ref}^{tree}`], { gitDir: mirror })));
  const unchanged = headTree === baseTree;
  if (isDropped(db, unit.id)) return null;

  if (listGates(db, project.id, "open").some((g) => g.unitId === unit.id && g.kind === "lead")) return hold("the unit lead has a question open for you");
  if (auto) {
    setAutoMergeWaiting(db, unit.id, null);
  } else if (project.mergePolicy === "human") {
    const gates = listGates(db, project.id).filter((g) => g.unitId === unit.id && g.kind === "land" && g.question.includes(head.slice(0, 10)));
    const gate = gates.at(-1);
    if (!gate) {
      cancelOpenGates(db, unit.id, ["land"], `the approved head moved to ${head.slice(0, 10)}`);
      addGate(db, {
        projectId: project.id,
        unitId: unit.id,
        kind: "land",
        question: unchanged
          ? `U${unit.seq} is approved at ${head.slice(0, 10)} but made no code changes against ${base}, and ${mr ? `has nothing to merge from ${mr.url}` : "has no pull/merge request"}. Accept it as done?`
          : `U${unit.seq} is approved and passes CI at ${head.slice(0, 10)}. Merge it into ${base}?${mr ? ` ${mr.url}` : ""}`,
        options: [unchanged ? "accept" : "land", "hold"],
        defaultOption: "hold",
      });
      return null;
    }
    if (!gateResolved(gate, unchanged ? "accept" : "land")) return null;
  }
  // A unit that changed nothing has nothing to merge: it finishes with no merge commit and no forge call.
  if (unchanged) {
    transitionUnit(db, unit.id, "merged", { sha: null, unchanged: true });
    return null;
  }

  // Nothing may be awaited between this look and the claim, or a drop could slip in before the merge.
  if (isDropped(db, unit.id)) return null;
  merging.add(unit.id);
  try {
    const message = mergeMessage(db, unit, mr?.number ?? null, resolveSetting(db, "yagura.url").value);
    if (forge && mr) {
      // The description is what a reader sees on the forge, so it gets the approval before the merge, not after.
      await forge.updateBody(mr.number, pullRequestBody(db, project, unit, resolveSetting(db, "yagura.url").value)).catch((e: unknown) => {
        recordEvent(db, "audit.body_failed", refs, { error: e instanceof Error ? e.message : String(e) });
      });
      try {
        await forge.mergeCommit(mr.number, head, message);
      } catch (e) {
        await recordRefusal(db, forge, mr.number, unit, e);
        return null;
      }
      const status = await forge.status(mr.number);
      recordMergeStatus(db, unit.id, status);
      if (status.state !== "merged") return null;
      finishMerged(db, unit, status.mergedSha!);
    } else {
      finishMerged(db, unit, await mergeWithoutForge(mirror, head, unitBase(db, unit), `${message.subject}\n\n${message.body}`, author(db, unit)));
    }
  } finally {
    merging.delete(unit.id);
  }
  await ensureMirror(repo.url, mirror);
  return { repoId: repo.id, base: unitBase(db, unit) };
}
