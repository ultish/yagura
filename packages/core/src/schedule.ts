import { isBuild, spendsAttempt, type Attempt, type FailureMode, type ProjectId, type Unit, type UnitId } from "./domain.js";
import { needsTestBuild, testBuildOf } from "./publish.js";
import { slotOrder } from "./runnext.js";
import { getProject, getUnit, listGates, listUnits, openLeadGate, scopePending, unitName, type Db } from "./store.js";

export interface Readiness {
  ready: Unit[];
  waiting: { unit: Unit; reason: string }[];
  stuck: { unit: Unit; reason: string }[];
}

// A waiting unit is ready once every unit it comes after has merged, and each of those that publishes has its test build out;
// one that comes after a dropped unit can never start.
export function readiness(db: Db, projectId: ProjectId): Readiness {
  const units = listUnits(db, projectId);
  const byId = new Map(units.map((u) => [u.id, u]));
  const find = (id: UnitId) => byId.get(id) ?? getUnit(db, id);
  const name = (on: Unit) => unitName(on, projectId);
  const halted = (on: Unit) => {
    if (on.projectId === projectId) return "";
    const p = getProject(db, on.projectId);
    return p.state === "closed" || p.state === "paused" ? `; project ${p.id} is ${p.state}` : p.andonReason ? `; project ${p.id} is stopped` : "";
  };
  const result: Readiness = { ready: [], waiting: [], stuck: [] };
  for (const u of units) {
    if (u.state !== "waiting" || !isBuild(u)) continue;
    if (scopePending(db, u.id)) {
      result.waiting.push({ unit: u, reason: "waiting for the planner to give what was cut from its scope an owner" });
      continue;
    }
    if (openLeadGate(db, u.id)) {
      result.waiting.push({ unit: u, reason: "waiting for your answer to the unit lead's question" });
      continue;
    }
    const open = u.after.map(find).filter((on) => on.state !== "merged");
    const dropped = open.find((on) => on.state === "dropped");
    if (dropped) result.stuck.push({ unit: u, reason: `comes after ${name(dropped)}, which was dropped` });
    else if (open.length) result.waiting.push({ unit: u, reason: `waiting for ${name(open[0]!)} to merge (now ${open[0]!.state}${halted(open[0]!)})` });
    else {
      const build = u.after
        .map(find)
        .filter((on) => needsTestBuild(db, on))
        .map((on) => ({ on, pub: testBuildOf(db, on) }))
        .find(({ pub }) => pub?.state !== "published");
      if (!build) result.ready.push(u);
      else if (build.pub?.state === "failed") result.waiting.push({ unit: u, reason: `${name(build.on)}'s test build failed: ${build.pub.reason}` });
      else result.waiting.push({ unit: u, reason: `waiting for ${name(build.on)}'s test build` });
    }
  }
  const order = new Map(slotOrder(units).map((u, i) => [u.id, i]));
  result.ready.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return result;
}

// The units of a project waiting only for an agent slot, in the order the engine hands slots out: a ready unit, or a building
// or judging one with no agent running. None while the project is stopped, paused or closed.
export function slotQueue(db: Db, projectId: ProjectId): UnitId[] {
  const project = getProject(db, projectId);
  if (project.state !== "active" || project.andonReason) return [];
  const units = listUnits(db, projectId);
  const ready = new Set(readiness(db, projectId).ready.map((u) => u.id));
  const agentRunning = new Set(
    (db.prepare("SELECT DISTINCT unit_id FROM attempts WHERE state = 'running'").all() as { unit_id: UnitId }[]).map((r) => r.unit_id),
  );
  const waits = (u: Unit) =>
    u.state === "waiting"
      ? ready.has(u.id)
      : (u.state === "building" || u.state === "judging") && !agentRunning.has(u.id) && !openLeadGate(db, u.id) && !scopePending(db, u.id);
  return slotOrder(units)
    .filter((u) => isBuild(u) && !u.heldAt && waits(u))
    .map((u) => u.id);
}

// The order a project's units are expected to get a slot in, if every agent now at work succeeds: the slot queue, then each
// waiting unit once those it comes after have merged. A unit the developer or another project holds up has no place, nor has one behind it.
export function runOrder(db: Db, projectId: ProjectId): UnitId[] {
  const project = getProject(db, projectId);
  if (project.state !== "active" || project.andonReason) return [];
  const units = listUnits(db, projectId);
  const own = new Set(units.map((u) => u.id));
  const asksYou = new Set(listGates(db, projectId, "open").map((g) => g.unitId));
  const heldUp = (u: Unit) => !!u.heldAt || asksYou.has(u.id) || scopePending(db, u.id);
  const testBuildFailed = (id: UnitId) => {
    const on = getUnit(db, id);
    return needsTestBuild(db, on) && testBuildOf(db, on)?.state === "failed";
  };
  const order = slotQueue(db, projectId);
  const willMerge = new Set<UnitId>([
    ...order,
    ...units.filter((u) => u.state === "merged" || (["building", "judging", "ready"].includes(u.state) && !heldUp(u))).map((u) => u.id),
  ]);
  let left = slotOrder(units).filter((u) => isBuild(u) && u.state === "waiting" && !willMerge.has(u.id) && !heldUp(u));
  for (;;) {
    const next = left.filter((u) => u.after.every((id) => (own.has(id) ? willMerge.has(id) : getUnit(db, id).state === "merged") && !testBuildFailed(id)));
    if (!next.length) return order;
    for (const u of next) {
      order.push(u.id);
      willMerge.add(u.id);
    }
    left = left.filter((u) => !willMerge.has(u.id));
  }
}

const RETRYABLE: ReadonlySet<FailureMode> = new Set(["network", "tool-error", "harness-error", "unknown"]);
const NEEDS_SPLIT: ReadonlySet<FailureMode> = new Set(["timebox", "context-exhausted", "oom"]);

export function failurePolicy(unit: Unit, allAttempts: Attempt[]): { action: "retry" | "block"; reason: string } {
  const attempts = allAttempts.filter((a) => a.role === "worker" && spendsAttempt(a));
  const last = attempts.at(-1);
  const mode = last?.failureMode ?? "unknown";
  if (attempts.length >= unit.maxAttempts) return { action: "block", reason: `used ${attempts.length} of ${unit.maxAttempts} attempts (last: ${mode})` };
  if (NEEDS_SPLIT.has(mode)) return { action: "block", reason: `${mode}: the unit is probably too large; the planner should split or narrow it` };
  if (RETRYABLE.has(mode)) return { action: "retry", reason: `${mode}: retrying with a fresh attempt` };
  return { action: "block", reason: `${mode}` };
}

export function runningAttempts(db: Db, filter: { projectId?: ProjectId; harness?: string } = {}): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM attempts a JOIN units u ON u.id = a.unit_id
         WHERE a.state = 'running' AND (? IS NULL OR u.project_id = ?) AND (? IS NULL OR a.harness = ?)`,
      )
      .get(filter.projectId ?? null, filter.projectId ?? null, filter.harness ?? null, filter.harness ?? null) as { n: number }
  ).n;
}
