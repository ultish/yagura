import { harnessPolicy, modelForHarness, preferredHarness } from "./harness/policy.js";
import { isGuideCreate } from "./guide.js";
import { isUpkeep } from "./upkeep.js";
import { markNewPages, readVerifyGuides, verifySection } from "./verify-guide.js";
import { briefStanding, promptPlugin } from "./prompts.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { attemptRecorder, runAgentSession, stopRequested, write, type RunContext } from "./agent.js";
import { closesIssues, commitSubject, pullRequestBody } from "./audit.js";
import { WORKER_REPORT, renderBrief, targetNotes } from "./brief.js";
import { notesForBrief } from "./notes.js";
import { checkoutUnit, commitBaseMerge, createUnitBranch, mergeWithBase, publishBranch, pushCheckout, syncCheckout, unitBranch } from "./branch.js";
import { resolveSetting } from "./config.js";
import { isDropped } from "./drop.js";
import { isHeld } from "./hold.js";
import { isBuild, type Attempt, type EnvironmentId, type ProjectId, type RenderedBrief, type RepoId, type Sha, type Unit, type UnitId } from "./domain.js";
import { listValues } from "./envvalues.js";
import { environmentSection } from "./actions.js";
import { builtBefore, unitEnv } from "./publish.js";
import { classifyFailure, ensureRecorded, savedHandoff, sessionReport, syntheticFailureHandoff } from "./finish.js";
import { forgeFor, getMergeRequest, saveMergeRequest } from "./forge.js";
import { addDetachedWorktree, discardLeftovers, ensureMirror, git, headSha, remoteBranch, resolveRef } from "./git.js";
import { layout } from "./paths.js";
import { describeRecords } from "./records.js";
import { judgeRejections, workerModel } from "./escalation.js";
import { installRelay, PUSH_BRANCH_VAR } from "./relay.js";
import { chooseResume, renderResumePrompt, roundText, type WorkerRound } from "./resume.js";
import { failurePolicy } from "./schedule.js";
import { requiredProjectSkills, skillMethod, unavailableSkills } from "./skills.js";
import {
  addUnitNote,
  createAttempt,
  getAttempt,
  getProject,
  getRepo,
  getUnit,
  lastTransition,
  listAttempts,
  now,
  recordEvent,
  setApprovedSha,
  setUnitBranch,
  setUnitProof,
  targetBranch,
  projectRepos,
  unitBase,
  transitionUnit,
  updateAttempt,
  type Db,
  getEnvironment,
  unitName,
} from "./store.js";

export type { RunContext } from "./agent.js";

// Read-only trunk checkouts of repos that already do it right; a resumed attempt keeps the paths its session saw.
async function referenceCheckouts(ctx: RunContext, projectId: ProjectId, seq: number, n: number, repoIds: string[]) {
  const out: { repoId: RepoId; path: string; sha: Sha }[] = [];
  for (const id of repoIds) {
    const ref = getRepo(ctx.db, id as RepoId);
    const mirror = layout(ctx.boot).mirror(ref.id);
    const branch = targetBranch(ctx.db, projectId, ref.id);
    await ensureMirror(ref.url, mirror, branch);
    const sha = await remoteBranch(mirror, ref.id, branch);
    const path = `${layout(ctx.boot).worktree(ref.id, projectId, seq, n)}.reference`;
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      await addDetachedWorktree(mirror, path, sha);
    }
    out.push({ repoId: ref.id, path, sha: (await headSha(path)) as Sha });
  }
  return out;
}

// The round the unit is building for, carried by the move that put it in building.
export function currentRound(db: Db, unitId: UnitId): WorkerRound {
  const round = lastTransition(db, unitId)?.data.round as WorkerRound | undefined;
  if (round) return round;
  return listAttempts(db, unitId).some((a) => a.role === "worker") ? { kind: "fresh", reason: "the earlier worker stopped" } : { kind: "first" };
}

// The worker attempt that already handed off in this round, when yagura stopped before acting on it.
function handedOffThisRound(db: Db, unitId: UnitId): Attempt | null {
  const since = lastTransition(db, unitId)?.ts ?? "";
  const last = listAttempts(db, unitId)
    .filter((a) => a.role === "worker")
    .at(-1);
  return last && last.state === "handed_off" && (last.startedAt ?? "") >= since ? last : null;
}

// One worker round of a building unit, then what yagura does with its hand-off. Run again after a crash, it picks up where it stopped.
export async function runWorkerRound(ctx: RunContext, unitId: UnitId): Promise<void> {
  const { db, boot } = ctx;
  const unit = getUnit(db, unitId);
  if (!isBuild(unit)) throw new Error(`U${unit.seq} is a ${unit.type} unit`);
  if (unit.state !== "building") throw new Error(`U${unit.seq} is ${unit.state}, not building`);
  const done = handedOffThisRound(db, unitId);
  if (done) return afterHandoff(ctx, unit, done);

  const project = getProject(db, unit.projectId);
  const repo = getRepo(db, unit.repoId!);
  const sctx = { projectId: project.id, repoId: repo.id };
  const setting = <K extends Parameters<typeof resolveSetting>[1]>(k: K) => resolveSetting(db, k, sctx).value;
  const policy = harnessPolicy(db, "worker", sctx);
  const harnessId = preferredHarness(db, policy);
  const adapter = ctx.adapters[harnessId];
  if (!adapter) throw new Error(`no adapter for harness ${harnessId}`);
  const paths = layout(boot);

  const mirror = paths.mirror(repo.id);
  const base = unitBase(db, unit);
  await ensureMirror(repo.url, mirror, base);
  installRelay(mirror);
  const branch = unitBranch(setting("git.branch_prefix"), project.id, unit.seq);
  const start = await createUnitBranch(mirror, repo.id, branch, base);
  setUnitBranch(db, unit.id, branch, base);
  const checkout = paths.checkout(repo.id, project.id, unit.seq);
  if (existsSync(checkout)) await syncCheckout(checkout, branch);
  else {
    mkdirSync(dirname(checkout), { recursive: true });
    await checkoutUnit(mirror, checkout, branch);
  }

  const round = currentRound(db, unitId);
  const models = { model: setting("role.worker.model"), expert: setting("role.worker.expert_model"), after: setting("worker.expert_after_rejections") };
  const rejections = judgeRejections(db, unit.id);
  const expertConfigured = models.expert !== null || setting("role.worker.expert_model.claude") !== null || setting("role.worker.expert_model.codex") !== null;
  const expertNow = expertConfigured && rejections >= models.after;
  const legacyWorkerModel = workerModel(rejections, models);
  const workerModelNow = modelForHarness(db, "worker", harnessId, sctx, legacyWorkerModel, policy.modelHarness, expertNow ? "expert_model" : "model");
  const lastWorker = listAttempts(db, unit.id)
    .filter((a) => a.role === "worker")
    .at(-1);
  const escalating = expertNow && !!lastWorker && judgeRejections(db, unit.id, lastWorker.n) < models.after;
  const choice =
    round.kind === "changes" || round.kind === "ci" || round.kind === "conflict" || round.kind === "lead"
      ? chooseResume(listAttempts(db, unit.id), {
          enabled: setting("work.resume_on_rejection"),
          canResume: adapter.canResume,
          harness: harnessId,
          maxContext: setting("work.resume_max_context"),
          windows: setting("model.context_windows"),
          escalating,
        })
      : { resume: null, fresh: null };
  const from = choice.resume;
  const attempt = createAttempt(db, unit.id, harnessId, workerModelNow);
  const refs = { projectId: project.id, unitId: unit.id, attemptId: attempt.id };
  if (choice.fresh) recordEvent(db, "attempt.fresh", refs, { reason: choice.fresh });

  const earlier = listAttempts(db, unit.id).filter((a) => a.role === "worker" && a.state === "handed_off");
  const projectSkills = requiredProjectSkills(db, unit);
  const references = await referenceCheckouts(ctx, project.id, unit.seq, attempt.n, setting("project.reference_repos"));
  const builds = builtBefore(db, unit);
  const envValues = unitEnv(db, project.environmentId, builds);
  const guides = readVerifyGuides(checkout);
  // Verification guides are repo-local skills too. Passing them through the
  // required skill list lets Codex resolve `.claude/skills` in this checkout
  // (and the normal home/plugin roots) and inject their contents up front.
  const workerSkills = [...new Set([...projectSkills, ...guides.map((guide) => guide.skill)])];
  const proof = markNewPages(unit.proof, guides);
  if (JSON.stringify(proof) !== JSON.stringify(unit.proof)) setUnitProof(db, unit.id, proof);
  const brief: RenderedBrief = {
    goal: unit.goal,
    repo: { id: repo.id, worktree: checkout, branch, baseSha: start },
    context: [
      ...targetNotes({ repo, branch: base }, projectRepos(db, project.id)),
      ...unit.context,
      ...unit.notes.map((n) => `Note: ${n}`),
      ...builds.map(
        ({ on, pub }) =>
          `${unitName(on, project.id)} (${on.repoId}) is published as ${pub.version}: depend on exactly this version wherever ${repo.id} uses ${on.repoId}. It is a test build, never a release.`,
      ),
      ...(round.kind === "first" ? [] : [roundText(round)]),
      ...earlier.map((a) => `What worker A${a.agentNo} recorded:\n${describeRecords(db, a.id) ?? "(nothing)"}`),
    ],
    notes: notesForBrief(db, unit.id, attempt.id),
    readonly: references.map((r) => ({ repoId: r.repoId, path: r.path, sha: r.sha })),
    acceptance: unit.acceptance,
    verify: verifySection(guides, unit.acceptance, proof, "worker"),
    environment: environmentSection(db, project.environmentId, repo.id),
    env: envValues,
    envNotes: Object.fromEntries(
      listValues(db, project.environmentId as EnvironmentId)
        .map((v) => [v.name, v.note])
        .filter(([, n]) => n),
    ),
    timeboxMinutes: Math.round(unit.timeboxSeconds / 60),
    forbidden: [
      `pushing any branch but ${branch}, force-pushing, or rebasing: merge instead`,
      "creating or pushing a tag: yagura tags the commit that merges a unit that asks for one, and pushes it",
      "opening, readying, merging, or closing a pull request: yagura does that",
    ],
    method:
      `Read and follow the yagura-worker skill first. Then read pstack:poteto-mode and ${isUpkeep(unit) || isGuideCreate(unit) ? "use it for how you work" : `follow its ${unit.playbook ?? "feature"} playbook`}. Read pstack:principle-prove-it-works and pstack:principle-test-behavior-not-implementation, and write the test that proves the change before the change itself. Use your harness's skill loader or the skill instructions included in the brief. All four skills are required.` +
      (isUpkeep(unit)
        ? " This is a guide upkeep, not a feature: follow pstack:maintain-verification-skill's pass over the repo's guide, change only files under .claude/skills/verify-*, never product code, and open no pull request or branch of your own: yagura does that."
        : "") +
      (isGuideCreate(unit)
        ? " This is a guide creation, not a feature: follow pstack:create-verification-skill to write the repo's guide under .claude/skills/verify-<app>/, drive one feature to prove it, change only files under .claude/skills/verify-*, never product code, and open no pull request or branch of your own: yagura does that."
        : "") +
      (unit.scaffold ? " This is a scaffold unit: build the new project's skeleton the way the project skills below say, and nothing more." : "") +
      skillMethod(workerSkills, harnessId === "codex"),
    report: WORKER_REPORT,
    standing: from ? "" : briefStanding(db, project.id, "worker", attempt.id),
  };
  const briefText = from
    ? renderResumePrompt({
        unit: `${project.id}/U${unit.seq}`,
        attempt: attempt.n,
        resumes: from.n,
        branch,
        round,
        timeboxMinutes: Math.round(unit.timeboxSeconds / 60),
        report: WORKER_REPORT,
      })
    : renderBrief(brief);
  write(paths.brief(project.id, unit.seq, attempt.n), briefText);

  if (isDropped(db, unit.id) || isHeld(db, unit.id)) return updateAttempt(db, attempt.id, { state: "stopped", endedAt: now() });
  const startedAt = now();
  updateAttempt(db, attempt.id, {
    state: "running",
    startedAt,
    worktreePath: checkout,
    branch,
    baseSha: start,
    resumesAttemptId: from?.id ?? null,
    ...(from && { notesSha: from.notesSha }),
  });

  const role = "worker";
  const work = (prompt: string, resume: string | undefined, reminder = false) =>
    runAgentSession(ctx, {
      recorder: attemptRecorder(db, {
        attempt,
        unit,
        projectId: project.id,
        role,
        inheritedSkills: reminder ? getAttempt(db, attempt.id).skills : from?.skills,
        projectSkills: workerSkills,
      }),
      adapter: reminder ? ctx.adapters[getAttempt(db, attempt.id).harness]! : adapter,
      policy,
      modelKind: expertNow ? "expert_model" : "model",
      legacyModel: legacyWorkerModel,
      projectSkills: workerSkills,
      freshPrompt: () => (from ? renderBrief({ ...brief, standing: briefStanding(db, project.id, "worker", attempt.id) }) : briefText),
      run: {
        prompt,
        bin: harnessId === "claude" ? setting("harness.claude.bin") : null,
        model: workerModelNow,
        permissionMode: setting("harness.claude.permission_mode"),
        pluginDirs: [promptPlugin(db, boot, project.id, { attemptId: attempt.id, role })],
        addDirs: references.map((r) => r.path),
        extraArgs: setting("harness.claude.extra_args"),
        resume,
        pushes: true,
      },
      cwd: checkout,
      env: { ...envValues, [PUSH_BRANCH_VAR]: branch },
      timeboxSeconds: unit.timeboxSeconds,
      logPath: reminder ? paths.log(project.id, unit.seq, attempt.n).replace(/\.jsonl$/, ".resume.jsonl") : paths.log(project.id, unit.seq, attempt.n),
    });
  const first = await work(briefText, from?.sessionId ?? undefined);
  const endedAt = now();

  const endStopped = async (exitCode: number | null) => {
    await discardLeftovers(checkout);
    updateAttempt(db, attempt.id, { state: "stopped", endedAt: now(), exitCode });
    recordEvent(db, "attempt.ended", refs, { stopped: true });
  };
  const stop = stopRequested(db, attempt.id);
  if (stop.stopped || isDropped(db, unit.id) || isHeld(db, unit.id)) {
    await endStopped(first.exitCode);
    if (isDropped(db, unit.id) || isHeld(db, unit.id)) return;
    if (stop.note) addUnitNote(db, unit.id, `The developer stopped attempt ${attempt.n}: ${stop.note}`);
    transitionUnit(db, unit.id, "waiting", { reason: "stopped by the developer", attempt: attempt.n });
    return;
  }

  // The handoff comes from what the agent recorded with yagura handoff; a clean session that recorded nothing is asked once.
  const session = await ensureRecorded(db, attempt.id, role, first, (prompt, sessionId) => work(prompt, sessionId, true));
  if (isDropped(db, unit.id) || isHeld(db, unit.id)) return endStopped(session.exitCode);
  const leftovers = await discardLeftovers(checkout);
  if (leftovers.paths.length) write(paths.leftovers(project.id, unit.seq, attempt.n), leftovers.patch);
  const head = (await headSha(checkout)) as Sha;
  const report = sessionReport(first, session);
  const handoff = savedHandoff(db, attempt.id);
  recordEvent(db, "attempt.ended", refs, { exit: session.exitCode, signal: session.signal, timedOut: session.timedOut, leftovers: leftovers.paths });

  if (!handoff) {
    const facts = {
      timedOut: session.timedOut,
      exitCode: session.exitCode,
      signal: session.signal,
      finalText: session.final?.text ?? null,
      finalIsError: session.final?.isError ?? true,
      stderrTail: session.stderrTail,
    };
    const mode = classifyFailure(facts);
    write(
      paths.handoff(project.id, unit.seq, attempt.n),
      syntheticFailureHandoff({
        unit: `${project.id}/U${unit.seq}`,
        attempt: attempt.n,
        mode,
        branch,
        startedAt,
        endedAt,
        lastActivity: session.lastActivity,
        facts,
      }),
    );
    updateAttempt(db, attempt.id, { state: "failed", endedAt, exitCode: session.exitCode, headSha: head, failureMode: mode });
    const policy = failurePolicy(getUnit(db, unit.id), listAttempts(db, unit.id));
    transitionUnit(db, unit.id, policy.action === "retry" ? "waiting" : "stuck", { attempt: attempt.n, mode, reason: policy.reason });
    return;
  }

  write(paths.handoff(project.id, unit.seq, attempt.n), report ?? "");
  db.prepare("INSERT INTO search (body, kind, ref_id, project_id) VALUES (?, 'handoff', ?, ?)").run(report ?? "", String(attempt.id), project.id);
  updateAttempt(db, attempt.id, { state: "handed_off", endedAt, exitCode: session.exitCode, headSha: head, handoffStatus: handoff.status });
  if (handoff.status === "stuck")
    return transitionUnit(db, unit.id, "stuck", {
      attempt: attempt.n,
      reason: handoff.reason ?? "the worker said it is stuck",
      trigger: round.kind === "conflict" ? "conflict" : "worker-stuck",
    });
  if (session.missingSkills.length && setting("method.enforce_required_skills")) {
    const finished = getAttempt(db, attempt.id);
    const unavailable = finished.harness === "codex" ? session.missingSkills : unavailableSkills(session.missingSkills, finished.pluginVersions);
    const skipped = session.missingSkills.filter((s) => !unavailable.includes(s));
    addUnitNote(
      db,
      unit.id,
      [
        unavailable.length
          ? `Attempt ${attempt.n} could not load ${unavailable.join(", ")}: the plugin is not installed where agents run. Install the required skills on the daemon machine.`
          : "",
        skipped.length ? `Attempt ${attempt.n} skipped required skills (${skipped.join(", ")}). Read and follow each one first.` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    return transitionUnit(db, unit.id, "stuck", {
      attempt: attempt.n,
      reason: unavailable.length ? "required skills not installed" : "skipped required skills",
      missing: session.missingSkills,
      unavailable,
    });
  }
  return afterHandoff(ctx, getUnit(db, unit.id), getAttempt(db, attempt.id));
}

// After a worker hands off done: yagura pushes the branch, keeps its draft pull request current, and makes sure it merges with
// its base before the judge looks; a conflict goes straight back to the worker.
async function afterHandoff(ctx: RunContext, unit: Unit, attempt: Attempt): Promise<void> {
  const { db, boot } = ctx;
  const project = getProject(db, unit.projectId);
  const repo = getRepo(db, unit.repoId!);
  const mirror = layout(boot).mirror(repo.id);
  const branch = unit.branch!;
  const base = unitBase(db, unit);
  const setting = <K extends Parameters<typeof resolveSetting>[1]>(k: K) => resolveSetting(db, k, { projectId: project.id, repoId: repo.id }).value;
  const refused = await pushCheckout(attempt.worktreePath!, branch);
  if (refused) return transitionUnit(db, unit.id, "stuck", { attempt: attempt.n, reason: `yagura could not push the branch: ${refused}` });
  await publishBranch(mirror, branch);

  await ensureMirror(repo.url, mirror, base);
  let head = await resolveRef(mirror, `refs/heads/${branch}`);
  const baseSha = await remoteBranch(mirror, repo.id, base);
  const own = await git(["merge-base", "--is-ancestor", head, baseSha], { gitDir: mirror }).then(
    () => false,
    () => true,
  );
  if (!own) return transitionUnit(db, unit.id, "stuck", { attempt: attempt.n, reason: "the worker handed off done with no commits of its own" });

  await openOrUpdateDraft(ctx, unit, head, baseSha);
  const merge = await mergeWithBase(mirror, head, baseSha);
  if (merge.kind === "conflict")
    return transitionUnit(db, unit.id, "building", {
      attempt: attempt.n,
      round: { kind: "conflict", base, baseSha, files: merge.files } satisfies WorkerRound,
    });
  if (merge.kind === "clean") {
    head = await commitBaseMerge(mirror, branch, merge, `Merge ${base} into ${branch}`, {
      name: setting("git.author_name"),
      email: setting("git.author_email"),
    });
    recordEvent(db, "unit.base_merged", { projectId: project.id, unitId: unit.id }, { base: merge.base, head });
  }
  updateAttempt(db, attempt.id, { headSha: head });
  setApprovedSha(db, unit.id, null);
  transitionUnit(db, unit.id, "judging", { attempt: attempt.n, head });
}

// The unit's draft pull request, opened at its first hand-off and kept current after; a repo without a forge has none.
export async function openOrUpdateDraft(ctx: RunContext, unit: Unit, head: Sha, baseSha: Sha): Promise<void> {
  const { db } = ctx;
  const repo = getRepo(db, unit.repoId!);
  const forge = forgeFor(db, repo);
  if (!forge) return;
  const project = getProject(db, unit.projectId);
  if (isDropped(db, unit.id)) return;
  const body = pullRequestBody(db, project, unit, resolveSetting(db, "yagura.url").value);
  const existing = getMergeRequest(db, unit.id);
  const pr = existing ?? (await forge.openDraft({ branch: unit.branch!, base: unitBase(db, unit), title: commitSubject(unit.title), body }));
  if (existing) await forge.updateBody(existing.number, body);
  else recordEvent(db, "pr.opened", { projectId: project.id, unitId: unit.id }, { number: pr.number, url: pr.url, closes: closesIssues(unit) });
  saveMergeRequest(db, {
    unitId: unit.id,
    forge: repo.forge,
    forgeRepo: forge.repo,
    number: pr.number,
    url: pr.url,
    branch: unit.branch!,
    headSha: head,
    baseSha,
  });
}
