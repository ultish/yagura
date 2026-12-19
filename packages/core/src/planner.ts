import { harnessPolicy, preferredHarness } from "./harness/policy.js";
import { readVerifyGuides } from "./verify-guide.js";
import { briefStanding, promptPlugin } from "./prompts.js";
import { getSpec } from "./spec.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { attemptRecorder, runAgentSession, stopRequested, write, type RunContext } from "./agent.js";
import { renderPlanBrief, targetNote } from "./brief.js";
import { resolveSetting } from "./config.js";
import type { ProjectId } from "./domain.js";
import { addDetachedWorktree, ensureMirror, removeWorktree, remoteBranch } from "./git.js";
import { layout } from "./paths.js";
import { applyDelta, PlanRejected, WORK_PLAYBOOKS, PlanDelta } from "./plan.js";
import { generateStatus, otherProjectsUnits } from "./status.js";
import {
  addUnit,
  createAttempt,
  getAttempt,
  getProject,
  getUnit,
  now,
  projectRepos,
  targetBranch,
  recordEvent,
  PLANNER_ANDON,
  setAndon,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";
import { ensureRecorded, sessionReport } from "./finish.js";
import { readStored } from "./read-stored.js";
import { getRecord } from "./records.js";

export interface PlanResult {
  drainId: number;
  outcome: "applied" | "rejected" | "failed";
  delta: PlanDelta | null;
  reason: string;
}

const MAX_CONSECUTIVE_REJECTIONS = 3;
const STOPPED = "planner stopped by operator";

export function lastDrainEventId(db: Db, projectId: ProjectId): number {
  return (db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE project_id = ? AND type = 'plan.drain_started'").get(projectId) as { id: number }).id;
}

export function latestDelta(db: Db, projectId: ProjectId): PlanDelta | null {
  const row = db.prepare("SELECT delta_json FROM drains WHERE project_id = ? AND applied = 1 ORDER BY id DESC LIMIT 1").get(projectId) as
    { delta_json: string } | undefined;
  return row ? readStored(PlanDelta, JSON.parse(row.delta_json)) : null;
}

function consecutiveRejections(db: Db, projectId: ProjectId): number {
  const rows = db
    .prepare("SELECT applied, rejection FROM drains WHERE project_id = ? AND finished_at IS NOT NULL AND COALESCE(rejection, '') <> ? ORDER BY id DESC LIMIT ?")
    .all(projectId, STOPPED, MAX_CONSECUTIVE_REJECTIONS) as { applied: number }[];
  let n = 0;
  for (const r of rows) {
    if (r.applied) break;
    n++;
  }
  return n;
}

export async function runPlanner(ctx: RunContext, projectId: ProjectId): Promise<PlanResult> {
  const { db, boot } = ctx;
  const project = getProject(db, projectId);
  const sctx = { projectId };
  const setting = <K extends Parameters<typeof resolveSetting>[1]>(k: K) => resolveSetting(db, k, sctx).value;
  const policy = harnessPolicy(db, "planner", sctx);
  const harnessId = preferredHarness(db, policy);
  const adapter = ctx.adapters[harnessId];
  if (!adapter) throw new Error(`no adapter for harness ${harnessId}`);
  const paths = layout(boot);
  const since = lastDrainEventId(db, projectId);

  const drainId = Number(db.prepare("INSERT INTO drains (project_id, started_at) VALUES (?, ?)").run(projectId, now()).lastInsertRowid);
  recordEvent(db, "plan.drain_started", { projectId }, { drain: drainId });
  const unit = addUnit(db, {
    projectId,
    type: "plan",
    repoId: null,
    title: `Planning round ${drainId}`,
    goal: `Planning round ${drainId}`,
    acceptance: ["a valid plan delta"],
    timeboxSeconds: setting("timebox.plan_seconds"),
    maxAttempts: 1,
  });
  db.prepare("UPDATE units SET created_by_drain_id = ? WHERE id = ?").run(drainId, unit.id);
  const attempt = createAttempt(db, unit.id, harnessId, setting("role.planner.model"));
  db.prepare("UPDATE drains SET planner_attempt_id = ? WHERE id = ?").run(attempt.id, drainId);

  const checkouts: { id: string; path: string; trunkSha: string; mirror: string; note?: string }[] = [];

  const finish = (outcome: PlanResult["outcome"], reason: string, delta: PlanDelta | null): PlanResult => {
    db.prepare("UPDATE drains SET delta_json = ?, applied = ?, rejection = ?, finished_at = ? WHERE id = ?").run(
      delta ? JSON.stringify(delta) : null,
      outcome === "applied" ? 1 : 0,
      outcome === "applied" ? null : reason,
      now(),
      drainId,
    );
    if (outcome !== "applied" && reason !== STOPPED) recordEvent(db, "plan.rejected", { projectId, unitId: unit.id }, { drain: drainId, reason });
    recordEvent(db, "plan.drain_finished", { projectId, unitId: unit.id }, { drain: drainId, outcome, reason });
    if (outcome !== "applied" && consecutiveRejections(db, projectId) >= MAX_CONSECUTIVE_REJECTIONS)
      setAndon(db, projectId, `${PLANNER_ANDON} ${MAX_CONSECUTIVE_REJECTIONS} times in a row; last: ${reason}`);
    return { drainId, outcome, delta, reason };
  };

  try {
    for (const repo of projectRepos(db, projectId)) {
      const mirror = paths.mirror(repo.id);
      const branch = targetBranch(db, projectId, repo.id);
      await ensureMirror(repo.url, mirror, branch);
      const trunkSha = await remoteBranch(mirror, repo.id, branch);
      const path = join(dirname(paths.worktree(repo.id, projectId, unit.seq, attempt.n)), `${projectId}-plan${drainId}`);
      mkdirSync(dirname(path), { recursive: true });
      await addDetachedWorktree(mirror, path, trunkSha);
      checkouts.push({ id: repo.id, path, trunkSha, mirror, note: targetNote(repo, branch)[0] });
    }
    const status = generateStatus(db, boot, projectId, since);
    write(join(boot.home, "projects", projectId, "status.md"), status);
    const briefText = renderPlanBrief({
      project: { id: project.id, goal: project.goal, predicate: project.predicate, standing: project.standing },
      repos: checkouts.map(({ id, path, trunkSha, note }) => ({ id, path, trunkSha, note })),
      status,
      others: otherProjectsUnits(db, projectId),
      playbooks: WORK_PLAYBOOKS,
      standing: briefStanding(db, projectId, "planner", attempt.id),
      timeboxMinutes: setting("timebox.work_seconds") / 60,
      spec: getSpec(db, projectId)?.text ?? null,
      scaffoldSkills: resolveSetting(db, "skills.scaffold", { projectId, environmentId: project.environmentId }).value,
      references: setting("project.reference_repos"),
      guides: checkouts.flatMap((c) => readVerifyGuides(c.path).map((g) => ({ repo: c.id, skill: g.skill, pages: g.pages }))),
    });
    write(paths.brief(projectId, unit.seq, attempt.n), briefText);
    transitionUnit(db, unit.id, "building", { attempt: attempt.n, drain: drainId });
    updateAttempt(db, attempt.id, { state: "running", startedAt: now() });

    const plan = (prompt: string, resume?: string) =>
      runAgentSession(ctx, {
        recorder: attemptRecorder(db, { attempt, unit, projectId, role: "planner", inheritedSkills: resume ? getAttempt(db, attempt.id).skills : undefined }),
        adapter: resume ? ctx.adapters[getAttempt(db, attempt.id).harness]! : adapter,
        policy,
        freshPrompt: () => briefText,
        run: {
          prompt,
          resume,
          bin: harnessId === "claude" ? setting("harness.claude.bin") : null,
          model: setting("role.planner.model"),
          permissionMode: setting("harness.claude.permission_mode"),
          pluginDirs: [promptPlugin(db, boot, projectId, { attemptId: attempt.id, role: "planner" })],
          addDirs: checkouts.slice(1).map((c) => c.path),
          extraArgs: setting("harness.claude.extra_args"),
        },
        cwd: checkouts[0]?.path ?? join(boot.home, "projects", projectId),
        env: {},
        timeboxSeconds: unit.timeboxSeconds,
        logPath: resume ? paths.log(projectId, unit.seq, attempt.n).replace(/\.jsonl$/, ".resume.jsonl") : paths.log(projectId, unit.seq, attempt.n),
      });
    const first = await plan(briefText);
    if (stopRequested(db, attempt.id).stopped) {
      updateAttempt(db, attempt.id, { state: "stopped", endedAt: now(), exitCode: first.exitCode });
      transitionUnit(db, unit.id, "dropped", { drain: drainId, reason: "stopped by operator" });
      return finish("failed", STOPPED, null);
    }
    // The plan comes from yagura plan, checked against the store when it was recorded; the report is kept for the developer.
    const session = await ensureRecorded(db, attempt.id, "planner", first, (prompt, sessionId) => plan(prompt, sessionId));
    const recorded = getRecord(db, attempt.id, "plan");
    const report = sessionReport(first, session);
    const text = report ?? (recorded ? "" : null);
    if (report) write(paths.handoff(projectId, unit.seq, attempt.n), report);
    updateAttempt(db, attempt.id, {
      state: text ? "handed_off" : "failed",
      endedAt: now(),
      exitCode: session.exitCode,
      failureMode: text ? null : session.timedOut ? "timebox" : "unknown",
    });
    if (!text) {
      transitionUnit(db, unit.id, "stuck", { drain: drainId });
      return finish("failed", "planner ended without recording a plan", null);
    }
    transitionUnit(db, unit.id, "merged", { drain: drainId });
    if (!recorded) return finish("rejected", "the planner recorded no plan: it must run yagura plan", null);
    try {
      const applied = applyDelta(db, projectId, recorded, drainId);
      return finish("applied", applied.warnings.join("; ") || recorded.summary, recorded);
    } catch (e) {
      if (e instanceof PlanRejected) return finish("rejected", e.message, recorded);
      throw e;
    }
  } catch (e) {
    // A throw would leave no event for planNeeded to see, so the project would never plan again and nothing would say why.
    const reason = e instanceof Error ? e.message : String(e);
    const attemptState = getAttempt(db, attempt.id).state;
    if (attemptState === "queued" || attemptState === "running")
      updateAttempt(db, attempt.id, { state: "failed", endedAt: now(), failureMode: "harness-error" });
    const state = getUnit(db, unit.id).state;
    if (state === "waiting" || state === "building") transitionUnit(db, unit.id, "stuck", { drain: drainId, reason });
    return finish("failed", reason, null);
  } finally {
    for (const c of checkouts) await removeWorktree(c.mirror, c.path).catch(() => undefined);
  }
}
