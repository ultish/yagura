import type { UnitId } from "./domain.js";
import { getProject, getUnit, now, recordEvent, type Db } from "./store.js";

// The developer's click after reviewing the pull request: yagura merges the unit as soon as nothing blocks it. The project's merge
// policy is untouched; the click stands in for the answer to the unit's merge gate.
export function enableAutoMerge(db: Db, unitId: UnitId): void {
  const unit = getUnit(db, unitId);
  if (getProject(db, unit.projectId).mergePolicy === "auto") throw new Error(`project ${unit.projectId} already merges under its auto-merge policy`);
  if (unit.state !== "ready") throw new Error(`U${unit.seq} is ${unit.state}; auto-merge can be enabled on a ready unit`);
  if (unit.autoMergeAt) return;
  db.prepare("UPDATE units SET auto_merge_at = ?, auto_merge_waiting = NULL, updated_at = ? WHERE id = ?").run(now(), now(), unitId);
  recordEvent(db, "unit.auto_merge", { projectId: unit.projectId, unitId }, { enabled: true, by: "developer" });
}

export function cancelAutoMerge(db: Db, unitId: UnitId): void {
  const unit = getUnit(db, unitId);
  if (!unit.autoMergeAt) return;
  if (unit.state === "merged") throw new Error(`U${unit.seq} has merged`);
  db.prepare("UPDATE units SET auto_merge_at = NULL, auto_merge_waiting = NULL, updated_at = ? WHERE id = ?").run(now(), unitId);
  recordEvent(db, "unit.auto_merge", { projectId: unit.projectId, unitId }, { enabled: false, by: "developer" });
}

export function setAutoMergeWaiting(db: Db, unitId: UnitId, why: string | null): void {
  db.prepare("UPDATE units SET auto_merge_waiting = ? WHERE id = ? AND auto_merge_at IS NOT NULL AND auto_merge_waiting IS NOT ?").run(why, unitId, why);
}
