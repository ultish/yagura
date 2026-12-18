import { TERMINAL_STATES, isBuild, type Unit, type UnitId } from "./domain.js";
import { getUnit, now, recordEvent, type Db } from "./store.js";

function markable(db: Db, unitId: UnitId): Unit {
  const unit = getUnit(db, unitId);
  if (!isBuild(unit)) throw new Error(`U${unit.seq} is a planning round and cannot be run next`);
  if (TERMINAL_STATES.has(unit.state)) throw new Error(`U${unit.seq} is ${unit.state} and cannot be run next`);
  return unit;
}

// The developer asks for a unit to get its project's next free agent slot ahead of the others; the latest ask goes first.
export function markRunNext(db: Db, unitId: UnitId): void {
  const unit = markable(db, unitId);
  if (unit.runNext !== null) throw new Error(`U${unit.seq} is already marked to run next`);
  db.transaction(() => {
    const { next } = db.prepare("SELECT COALESCE(MAX(run_next), 0) + 1 AS next FROM units WHERE project_id = ?").get(unit.projectId) as { next: number };
    db.prepare("UPDATE units SET run_next = ?, updated_at = ? WHERE id = ?").run(next, now(), unitId);
    recordEvent(db, "unit.run_next", { projectId: unit.projectId, unitId }, { marked: true });
  })();
}

export function unmarkRunNext(db: Db, unitId: UnitId): void {
  const unit = getUnit(db, unitId);
  if (unit.runNext === null) throw new Error(`U${unit.seq} is not marked to run next`);
  db.transaction(() => {
    db.prepare("UPDATE units SET run_next = NULL, updated_at = ? WHERE id = ?").run(now(), unitId);
    recordEvent(db, "unit.run_next", { projectId: unit.projectId, unitId }, { marked: false });
  })();
}

// The order slots go out in: the latest marked unit first, then the unfinished units each marked unit comes after (directly or
// indirectly) take its place, then the rest by creation order.
export function slotOrder(units: Unit[]): Unit[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  const rank = new Map<UnitId, number>();
  const lift = (id: UnitId, mark: number, seen: Set<UnitId>) => {
    const u = byId.get(id);
    if (!u || seen.has(id)) return;
    seen.add(id);
    if (!TERMINAL_STATES.has(u.state)) rank.set(id, Math.max(rank.get(id) ?? 0, mark));
    for (const dep of u.after) lift(dep, mark, seen);
  };
  for (const u of units) if (u.runNext !== null && !TERMINAL_STATES.has(u.state)) lift(u.id, u.runNext, new Set());
  return [...units].sort((a, b) => (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0) || a.seq - b.seq);
}
