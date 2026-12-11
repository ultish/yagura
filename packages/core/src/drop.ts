import { stopAttempt } from "./agent.js";
import { isBuild, type Unit, type UnitId } from "./domain.js";
import { forgeFor, getMergeRequest } from "./forge.js";
import { cancelOpenGates, getAttempt, getRepo, getUnit, lastTransition, listAttempts, recordEvent, transitionUnit, type Db } from "./store.js";

const KILL_GRACE_MS = 10_000;

// Units whose merge is on its way to the forge or the base: too late to drop. The merge step and the drop run in the daemon.
export const merging = new Set<UnitId>();
const closing = new Set<UnitId>();

// Whatever agent runs on the unit is asked to end, and killed if it has not ended after a grace period.
export function endRunningAgents(db: Db, unitId: UnitId, note: string | null): void {
  for (const a of listAttempts(db, unitId)) {
    if (a.state !== "running" || !stopAttempt(db, a.id, note)) continue;
    setTimeout(() => {
      try {
        if (getAttempt(db, a.id).state === "running") process.kill(-a.pid!, "SIGKILL");
      } catch {}
    }, KILL_GRACE_MS).unref();
  }
}

export const isDropped = (db: Db, unitId: UnitId) => getUnit(db, unitId).state === "dropped";

function refuseDrop(db: Db, unitId: UnitId): Unit {
  const unit = getUnit(db, unitId);
  if (!isBuild(unit)) throw new Error(`U${unit.seq} is a planning round and cannot be dropped`);
  if (unit.state === "merged" || unit.state === "dropped") throw new Error(`U${unit.seq} is ${unit.state} and cannot be dropped`);
  if (merging.has(unitId)) throw new Error(`U${unit.seq} is being merged and can no longer be dropped`);
  return unit;
}

// The developer is done with a unit: it is dropped for good, whatever is running on it ends, and its pull request closes.
export async function dropUnit(db: Db, unitId: UnitId, reason = ""): Promise<void> {
  const unit = refuseDrop(db, unitId);
  const mr = getMergeRequest(db, unitId);
  const forge = unit.repoId ? forgeFor(db, getRepo(db, unit.repoId)) : null;
  if (unit.state === "ready" && forge && mr) {
    const status = await forge.status(mr.number).catch(() => null);
    if (status?.state === "merged") throw new Error(`U${unit.seq} is already merged on the forge; yagura records that at its next check`);
    refuseDrop(db, unitId);
  }
  const said = reason.trim() ? `The developer dropped it: ${reason.trim()}` : "The developer dropped it.";
  transitionUnit(db, unitId, "dropped", { by: "developer", reason: said });
  cancelOpenGates(db, unitId, ["land", "lead"], "the developer dropped the unit");
  endRunningAgents(db, unitId, null);
  await closeDroppedRequest(db, unitId);
}

// A dropped unit, however it was dropped, whose pull request is still open: the drop came where there was no forge to call, the forge
// was away, or a hand-off opened the request as the drop came.
export function closeDue(db: Db, unit: Unit): boolean {
  return unit.state === "dropped" && getMergeRequest(db, unit.id)?.state === "open";
}

function closingComment(db: Db, unitId: UnitId): string {
  const { by, reason } = lastTransition(db, unitId)!.data;
  const text = typeof reason === "string" && reason ? reason : "Dropped.";
  return by === "planner" ? `The planner cancelled it: ${text}` : text;
}

export async function closeDroppedRequest(db: Db, unitId: UnitId): Promise<void> {
  const unit = getUnit(db, unitId);
  if (closing.has(unitId) || !closeDue(db, unit)) return;
  const forge = forgeFor(db, getRepo(db, unit.repoId!));
  if (!forge) return;
  const mr = getMergeRequest(db, unitId)!;
  closing.add(unitId);
  try {
    const { state } = await forge.status(mr.number);
    if (state === "open") await forge.close(mr.number, closingComment(db, unitId));
    db.prepare("UPDATE merge_requests SET state = ? WHERE unit_id = ?").run(state === "open" ? "closed" : state, unitId);
  } catch (e) {
    // The drop stands without the forge; the engine tries again.
    recordEvent(db, "pr.close_failed", { projectId: unit.projectId, unitId }, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    closing.delete(unitId);
  }
}
