import type { Unit, UnitId } from "./domain.js";
import { isBuild } from "./domain.js";
import { endRunningAgents, merging } from "./drop.js";
import { addUnitNote, getUnit, now, recordEvent, type Db } from "./store.js";

// The stop note of an agent ended by a hold: the round it ran is not over, only paused, so nothing of it is counted or recorded as a failure.
export const HOLD_STOP_NOTE = "the developer held the unit";

export const isHeld = (db: Db, unitId: UnitId) => getUnit(db, unitId).heldAt !== null;

function holdable(db: Db, unitId: UnitId): Unit {
  const unit = getUnit(db, unitId);
  if (!isBuild(unit)) throw new Error(`U${unit.seq} is a planning round and cannot be paused`);
  if (unit.state === "merged" || unit.state === "dropped") throw new Error(`U${unit.seq} is ${unit.state} and cannot be paused`);
  if (merging.has(unitId)) throw new Error(`U${unit.seq} is being merged and can no longer be paused`);
  return unit;
}

// The developer holds a unit: it starts no worker, judge or unit lead until released, and an agent running on it ends as stopped
// with the unit left in its state, so the hold moves nothing and spends no try.
export function holdUnit(db: Db, unitId: UnitId, reason = ""): void {
  const unit = holdable(db, unitId);
  if (unit.heldAt) throw new Error(`U${unit.seq} is already paused`);
  const why = reason.trim();
  db.prepare("UPDATE units SET held_at = ?, hold_reason = ?, updated_at = ? WHERE id = ?").run(now(), why || null, now(), unitId);
  recordEvent(db, "unit.held", { projectId: unit.projectId, unitId }, { reason: why || null });
  if (why) addUnitNote(db, unitId, `Paused by the developer: ${why}`);
  endRunningAgents(db, unitId, HOLD_STOP_NOTE);
}

export function releaseUnit(db: Db, unitId: UnitId, note = ""): void {
  const unit = getUnit(db, unitId);
  if (!unit.heldAt) throw new Error(`U${unit.seq} is not paused`);
  const said = note.trim();
  db.prepare("UPDATE units SET held_at = NULL, hold_reason = NULL, updated_at = ? WHERE id = ?").run(now(), unitId);
  recordEvent(db, "unit.released", { projectId: unit.projectId, unitId }, { note: said || null });
  if (said) addUnitNote(db, unitId, `Resumed by the developer: ${said}`);
}
