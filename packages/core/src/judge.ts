import { harnessPolicy, preferredHarness } from "./harness/policy.js";
import { developerNotesSection, targetNotes } from "./brief.js";
import { notesForBrief } from "./notes.js";
import { readVerifyGuides, verifySection } from "./verify-guide.js";
import { environmentSection } from "./actions.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { attemptRecorder, runAgentSession, write, type RunContext } from "./agent.js";
import { checkoutUnit } from "./branch.js";
import { removeCheckout } from "./cleanup.js";
import { resolveSetting } from "./config.js";
import { isDropped } from "./drop.js";
import { isHeld } from "./hold.js";
import type { Attempt, Sha, Unit, UnitId } from "./domain.js";
import { baseWorktree, listEvidenceRuns } from "./evidence.js";
import { classifyFailure, ensureRecorded, sessionReport } from "./finish.js";
import { ciSection, readCi, recordCi } from "./ci.js";
import { forgeFor, getMergeRequest } from "./forge.js";
import { ensureMirror, git, resolveRef, remoteBranch } from "./git.js";
import { layout } from "./paths.js";
import { briefStanding, promptPlugin } from "./prompts.js";
import { describeRecords, getRecord } from "./records.js";
import { recordInstructions } from "./record-usage.js";
import type { WorkerRound } from "./resume.js";
import { pullRequestBody } from "./audit.js";
import { getSpec } from "./spec.js";
import { getProposal, listDecisions } from "./threads.js";
import {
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
  transitionUnit,
  updateAttempt,
  type Db,
  projectRepos,
  unitBase,
} from "./store.js";

const DIFF_LIMIT = 200_000;
const STAT_LIMIT = 20_000;

export const JUDGE_REPORT = recordInstructions(
  ["judge"],
  [
    "- `approve` only when every acceptance outcome holds on this head, citing the runs you made that show it (--runs).",
    "- `approve --after-ci` when everything else holds and the only thing left is CI still running on this head. yagura waits for it: if it passes, your approval stands with no other judge; if it fails, the worker gets the log. It is refused when no CI is running.",
    "- `changes` with one --finding per problem, each `<file:line> what is wrong`; the worker gets them as written.",
    "- `ask` when only a person can settle it (the goal is ambiguous, two outcomes contradict); the unit lead decides what happens.",
    '- --stale-page "<page>: what is wrong" on any verdict, for a guide page you found stale that this unit did not cause (do not fail the unit for it): yagura sends a guide upkeep for the repo.',
  ],
);

export interface JudgeBrief {
  unit: string;
  timeboxMinutes: number;
  goal: string;
  acceptance: string[];
  context: string[];
  notes: string[];
  spec: string | null;
  decisions: string[];
  checkout: string;
  head: Sha;
  diffBase: Sha;
  diff: string;
  verify?: string;
  environment: string;
  worker: string[];
  runs: string[];
  ci: string;
  lastRound: string[];
  // What changed since the last judge's verdict, and what that judge ran; null on a first round.
  since: { head: Sha; changed: string; runs: string[] } | null;
  standing: string;
}

const list = (items: string[], empty = "(none)") => (items.length ? items.map((i) => `- ${i}`).join("\n") : empty);

const sinceSection = (since: NonNullable<JudgeBrief["since"]>, head: Sha) => `## SINCE THE LAST ROUND
An earlier judge gave a verdict on ${since.head}. Its verdict does not bind you, and it may have missed problems, in files that have not changed since too: judge the whole change, not only this part.

${since.head === head ? "Nothing changed since: the head is the same." : `Changed since then, with anything merged from the base (\`git diff ${since.head} HEAD\` shows it):\n\n${since.changed || "(no file differs)"}`}

What that judge ran. yagura recorded each result:
${list(since.runs)}

Do not repeat a run that passed there on the head when nothing changed since could alter its result: rely on it, and say so in your final report. Run again whatever the changes could affect; when you cannot tell, run it. Always run yourself: every page the unit names, the check of each problem the last round found, and any check that judge left out. \`--runs\` takes only your own runs.

`;

// The judge forms its own view before it reads the worker's: the goal and the change first, its own runs next, and the worker's
// account last, as claims to check.
export function renderJudgeBrief(b: JudgeBrief): string {
  return `# yagura brief: judge ${b.unit}

You are the judge. You took no part in this work and carry nothing from any earlier round. Decide whether the change meets the goal, from the change itself and from runs you make yourself. You cannot ask questions, and you change nothing in the branch.

## GOAL
${b.goal}

## ACCEPTANCE
${list(b.acceptance)}

## CONTEXT
${list(b.context)}

${developerNotesSection(b.notes)}${b.spec?.trim() ? `## SPEC\nThe developer's living spec for this project.\n\n${b.spec.trim()}\n\n` : ""}## DECISIONS ALREADY MADE
Active decisions of the thread whose proposal created this unit; a unit with no such thread has none.
${list(b.decisions)}

A decision and the spec may disagree. Neither is newer by default, so do not assume the newer intent: report the conflict (as a finding, or as a question when only a person can settle it) rather than silently choosing one.

## THE CHANGE
Your checkout ${b.checkout} is at the head ${b.head}. The change is everything since ${b.diffBase}, where the branch left its base.

${b.diff}

${b.verify ? `## VERIFY\n${b.verify}\n\n` : ""}## YOUR RUNS
${b.environment}
Run what proves or disproves each outcome with \`yagura evidence run -- <command>\`; yagura runs it on this head and gives you a run id. When running a test on the base would tell you something (does it fail without the change?), add \`--at base\`.

${b.since ? sinceSection(b.since, b.head) : ""}## CI
${b.ci}

yagura merges nothing while CI is failing or still running on its head, so CI only matters to your verdict when an acceptance outcome asks for it. Then use the result above. If it was still running, judge everything else and record \`approve --after-ci\` rather than wait or ask.

## YOUR TIME
You have ${b.timeboxMinutes} minutes in all. At that point your session is stopped and you leave no verdict, so the round is wasted and the unit goes to its lead. Record your verdict before then, even a partial one (changes, or a question), and do not keep exploring once every outcome is checked.
- Check what the change touches, not every component of the repo. A sweep over everything is one command that can take most of your time.
- Use the repo's own scripts and verification pages for a check. Write a one-off script only when none covers it, and run it on the smallest set that decides the outcome.
- Give every long command a deadline, and treat one that runs more than a few minutes as a sign to narrow it.

## WHAT TO LOOK FOR
Every round takes a worker session and another judge, so find everything in this one. The first problem does not end your look: check every outcome and read the whole change, then send all the problems back together. When your time is running out, send back what you have.
- Every acceptance outcome holds.
- Tests check behaviour, rather than passing whatever the code does.
- No placeholders, empty functions, stubs, TODOs, or disabled or skipped tests standing in for required behaviour, unless the context says another unit fills them in.
- No changes that have nothing to do with the goal, and no secrets.

## THE WORKER'S ACCOUNT
Read this only after you have judged the change yourself. Check its claims: evidence that does not resolve, or runs that did not pass, count against the work.

What the worker recorded:
${list(b.worker)}

Its recorded runs:
${list(b.runs)}

What the last round asked for:
${list(b.lastRound)}

## METHOD
Load the yagura-judge skill first and follow it.

## REPORT
${JUDGE_REPORT}

## STANDING ORDERS
${b.standing.trim() || "(none)"}
`;
}

// The judge round already ran when yagura stopped before acting on its verdict.
function judgedThisRound(db: Db, unitId: UnitId): Attempt | null {
  const since = lastTransition(db, unitId)?.ts ?? "";
  const last = listAttempts(db, unitId)
    .filter((a) => a.role === "judge")
    .at(-1);
  return last && (last.startedAt ?? "") >= since && last.state !== "running" && last.state !== "queued" ? last : null;
}

// The newest judge that left a verdict. One that failed or was stopped after it does not hide what it asked for.
export function lastJudged(db: Db, unitId: UnitId): { attempt: Attempt; findings: string[] } | null {
  for (const attempt of listAttempts(db, unitId)
    .filter((a) => a.role === "judge")
    .reverse()) {
    const record = getRecord(db, attempt.id, "judge");
    if (record) return { attempt, findings: record.verdict === "changes" ? record.findings : [] };
  }
  return null;
}

// Null when the earlier head is no longer in the branch, so there is nothing sound to compare with.
async function sinceLastRound(db: Db, mirror: string, last: Attempt | undefined, head: Sha): Promise<JudgeBrief["since"]> {
  if (!last?.headSha) return null;
  try {
    await git(["merge-base", "--is-ancestor", last.headSha, head], { gitDir: mirror });
  } catch {
    return null;
  }
  const changed = await git(["diff", "--stat=160", "--no-color", last.headSha, head], { gitDir: mirror });
  return {
    head: last.headSha,
    changed: changed.length > STAT_LIMIT ? `(${changed.split("\n").at(-1)!.trim()}; too many to list)` : changed,
    runs: listEvidenceRuns(db, last.id).map(
      (r) =>
        `run:${r.id} on the ${r.at}${r.page ? `, page ${r.page}` : ""}: \`${r.command}\` ${r.timedOut ? "timed out" : `exit ${r.exitCode}`}${r.tampered ? ", but it changed the checkout, so do not rely on it" : ""}, ${Math.round(r.durationMs / 1000)}s`,
    ),
  };
}

// How many rounds running the judge has asked for changes, the latest included.
function changeRounds(db: Db, unitId: UnitId): number {
  let n = 0;
  for (const a of listAttempts(db, unitId)
    .filter((x) => x.role === "judge")
    .reverse()) {
    if (getRecord(db, a.id, "judge")?.verdict !== "changes") break;
    n++;
  }
  return n;
}

// Removes a judge's head and base checkouts; false when either is left behind.
async function removeCheckouts(db: Db, refs: Parameters<typeof recordEvent>[2], checkout: string): Promise<boolean> {
  let gone = true;
  for (const path of [checkout, baseWorktree(checkout)]) {
    const error = await removeCheckout(path);
    if (error === null) continue;
    recordEvent(db, "checkout.remove_failed", refs, { path, error });
    gone = false;
  }
  return gone;
}

// An earlier round's checkout that cannot be removed stays where it is for the sweeper, and this round takes the next name.
async function clearedCheckout(db: Db, refs: Parameters<typeof recordEvent>[2], stem: string): Promise<string> {
  for (let n = 1; n <= 20; n++) {
    const checkout = n === 1 ? stem : `${stem}.${n}`;
    if (await removeCheckouts(db, refs, checkout)) return checkout;
  }
  throw new Error(`could not clear a judge checkout at ${stem}, nor at 19 names after it`);
}

// The project's spec, and the active decisions of the thread whose proposal created the unit and no other thread's.
export function judgeContext(db: Db, unit: Unit): { spec: string | null; decisions: string[] } {
  const threadId = unit.originProposalId === null ? null : getProposal(db, unit.originProposalId).threadId;
  return {
    spec: getSpec(db, unit.projectId)?.text ?? null,
    decisions: threadId === null ? [] : listDecisions(db, threadId, { activeOnly: true }).map((d) => `D${d.id}: ${d.text}`),
  };
}

// One judge round of a judging unit: a fresh session on a fresh checkout of the head, then yagura acts on its verdict.
export async function runJudgeRound(ctx: RunContext, unitId: UnitId): Promise<void> {
  const { db, boot } = ctx;
  const unit = getUnit(db, unitId);
  if (unit.state !== "judging") throw new Error(`U${unit.seq} is ${unit.state}, not judging`);
  const done = judgedThisRound(db, unitId);
  if (done) return applyVerdict(ctx, unit, done);

  const project = getProject(db, unit.projectId);
  const repo = getRepo(db, unit.repoId!);
  const sctx = { projectId: project.id, repoId: repo.id };
  const setting = <K extends Parameters<typeof resolveSetting>[1]>(k: K) => resolveSetting(db, k, sctx).value;
  const policy = harnessPolicy(db, "judge", sctx);
  const harnessId = preferredHarness(db, policy);
  const adapter = ctx.adapters[harnessId];
  if (!adapter) throw new Error(`no adapter for harness ${harnessId}`);
  const paths = layout(boot);
  const mirror = paths.mirror(repo.id);
  const base = unitBase(db, unit);
  await ensureMirror(repo.url, mirror, base);
  const head = await resolveRef(mirror, `refs/heads/${unit.branch!}`);
  const baseSha = await remoteBranch(mirror, repo.id, base);
  const diffBase = (await git(["merge-base", head, baseSha], { gitDir: mirror })) as Sha;

  const refs = { projectId: project.id, unitId: unit.id };
  const checkout = await clearedCheckout(db, refs, `${paths.checkout(repo.id, project.id, unit.seq)}.judge`);
  mkdirSync(dirname(checkout), { recursive: true });
  await checkoutUnit(mirror, checkout, unit.branch!);
  await git(["checkout", "--quiet", "--detach", head], { cwd: checkout });
  await checkoutUnit(mirror, baseWorktree(checkout), unit.branch!);
  await git(["checkout", "--quiet", "--detach", diffBase], { cwd: baseWorktree(checkout) });

  const attempts = listAttempts(db, unit.id);
  const workers = attempts.filter((a) => a.role === "worker" && a.state === "handed_off");
  const last = lastJudged(db, unit.id);
  const since = await sinceLastRound(db, mirror, last?.attempt, head);
  const diff = await git(["diff", "--stat", "--patch", "--no-color", diffBase, head], { gitDir: mirror });
  const { spec, decisions } = judgeContext(db, unit);
  const ci = await readCi(db, unit, head);

  if (isDropped(db, unit.id) || isHeld(db, unit.id)) {
    await removeCheckouts(db, refs, checkout);
    return;
  }
  const attempt = createAttempt(db, unit.id, harnessId, setting("role.judge.model"));
  recordCi(db, unit, attempt.id, head, ci);
  const brief = renderJudgeBrief({
    unit: `${project.id}/U${unit.seq}`,
    goal: unit.goal,
    acceptance: unit.acceptance,
    context: [...targetNotes({ repo, branch: base }, projectRepos(db, project.id)), ...unit.context],
    notes: notesForBrief(db, unit.id, attempt.id),
    spec,
    decisions,
    checkout,
    head,
    diffBase,
    diff: diff.length > DIFF_LIMIT ? `(the diff is ${diff.length} bytes; read it in your checkout with \`git diff ${diffBase} HEAD\`)` : diff || "(empty)",
    verify: verifySection(readVerifyGuides(checkout), unit.acceptance, unit.proof, "judge"),
    environment: environmentSection(db, project.environmentId, unit.repoId),
    timeboxMinutes: Math.round(setting("timebox.judge_seconds") / 60),
    worker: workers.map((a) => `A${a.agentNo}: ${describeRecords(db, a.id) ?? "(nothing recorded)"}`),
    runs: workers.flatMap((a) =>
      listEvidenceRuns(db, a.id).map(
        (r) => `run:${r.id} by A${a.agentNo} on ${r.sha.slice(0, 10)}: \`${r.command}\` ${r.timedOut ? "timed out" : `exit ${r.exitCode}`}`,
      ),
    ),
    ci: ciSection(ci, head),
    lastRound: last?.findings ?? [],
    since,
    standing: briefStanding(db, project.id, "judge", attempt.id),
  });
  write(paths.brief(project.id, unit.seq, attempt.n), brief);
  updateAttempt(db, attempt.id, { state: "running", startedAt: now(), worktreePath: checkout, branch: unit.branch, baseSha: diffBase, headSha: head });

  const role = "judge";
  const judge = (prompt: string, resume: string | undefined, reminder = false) =>
    runAgentSession(ctx, {
      recorder: attemptRecorder(db, { attempt, unit, projectId: project.id, role }),
      adapter: resume ? ctx.adapters[getAttempt(db, attempt.id).harness]! : adapter,
      policy,
      freshPrompt: () => brief,
      run: {
        prompt,
        bin: harnessId === "claude" ? setting("harness.claude.bin") : null,
        model: setting("role.judge.model"),
        permissionMode: setting("harness.claude.permission_mode"),
        pluginDirs: [promptPlugin(db, boot, project.id, { attemptId: attempt.id, role })],
        addDirs: [baseWorktree(checkout)],
        extraArgs: setting("harness.claude.extra_args"),
        resume,
      },
      cwd: checkout,
      env: {},
      timeboxSeconds: setting("timebox.judge_seconds"),
      reapLeftovers: true,
      logPath: reminder ? paths.log(project.id, unit.seq, attempt.n).replace(/\.jsonl$/, ".resume.jsonl") : paths.log(project.id, unit.seq, attempt.n),
    });
  const first = await judge(brief, undefined);
  const session =
    isDropped(db, unit.id) || isHeld(db, unit.id)
      ? first
      : await ensureRecorded(db, attempt.id, role, first, (prompt, sessionId) => judge(prompt, sessionId, true));
  if (isDropped(db, unit.id) || isHeld(db, unit.id)) {
    updateAttempt(db, attempt.id, { state: "stopped", endedAt: now(), exitCode: session.exitCode });
    await removeCheckouts(db, { ...refs, attemptId: attempt.id }, checkout);
    return;
  }
  write(paths.handoff(project.id, unit.seq, attempt.n), sessionReport(first, session) ?? "");
  const verdict = getRecord(db, attempt.id, "judge");
  const mode = verdict
    ? null
    : classifyFailure({
        timedOut: session.timedOut,
        exitCode: session.exitCode,
        signal: session.signal,
        finalText: session.final?.text ?? null,
        finalIsError: session.final?.isError ?? true,
        stderrTail: session.stderrTail,
      });
  updateAttempt(db, attempt.id, { state: verdict ? "handed_off" : "failed", endedAt: now(), exitCode: session.exitCode, failureMode: mode });
  await removeCheckouts(db, { ...refs, attemptId: attempt.id }, checkout);
  return applyVerdict(ctx, getUnit(db, unit.id), getAttempt(db, attempt.id));
}

async function applyVerdict(ctx: RunContext, unit: Unit, attempt: Attempt): Promise<void> {
  const { db } = ctx;
  const verdict = getRecord(db, attempt.id, "judge");
  const refs = { projectId: unit.projectId, unitId: unit.id, attemptId: attempt.id };
  if (!verdict) {
    const failedBefore = listAttempts(db, unit.id)
      .filter((a) => a.role === "judge")
      .slice(-2)
      .every((a) => a.state === "failed");
    recordEvent(db, "judge.no_verdict", refs, { mode: attempt.failureMode });
    if (failedBefore) return transitionUnit(db, unit.id, "stuck", { reason: `two judge sessions in a row ended without a verdict (${attempt.failureMode})` });
    return transitionUnit(db, unit.id, "judging", { reason: `the judge ended without a verdict (${attempt.failureMode}); a fresh judge looks again` });
  }
  for (const stale of verdict.stalePages ?? []) recordEvent(db, "guide.stale", refs, { repo: unit.repoId, report: stale });
  if (verdict.verdict === "ask")
    return transitionUnit(db, unit.id, "stuck", { reason: `the judge asks: ${verdict.question}`, question: verdict.question, trigger: "judge-asks" });
  if (verdict.verdict === "changes") {
    const rounds = changeRounds(db, unit.id);
    const max = resolveSetting(db, "judge.max_rounds", { projectId: unit.projectId, repoId: unit.repoId ?? undefined }).value;
    if (rounds >= max)
      return transitionUnit(db, unit.id, "stuck", {
        reason: `the judge asked for changes ${rounds} rounds running`,
        findings: verdict.findings,
        trigger: "changes-rounds",
      });
    return transitionUnit(db, unit.id, "building", { round: { kind: "changes", findings: verdict.findings } satisfies WorkerRound });
  }
  const head = attempt.headSha!;
  setApprovedSha(db, unit.id, head);
  const forge = forgeFor(db, getRepo(db, unit.repoId!));
  const mr = getMergeRequest(db, unit.id);
  if (forge && mr) {
    // The developer may have merged or closed the pull request while the judge worked; the merge step reads that off the forge and adopts or sticks it.
    const status = await forge.status(mr.number);
    if (status.state === "open") {
      await forge.updateBody(mr.number, pullRequestBody(db, getProject(db, unit.projectId), unit, resolveSetting(db, "yagura.url").value));
      await forge.markReady(mr.number);
      db.prepare("UPDATE merge_requests SET draft = 0 WHERE unit_id = ?").run(unit.id);
    }
  }
  transitionUnit(db, unit.id, "ready", { head, runs: verdict.runs, ...(verdict.afterCi ? { afterCi: true } : {}) });
}
