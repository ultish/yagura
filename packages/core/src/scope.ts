import type { ProjectId, Unit } from "./domain.js";
import { addGate, addScopeChange, getUnit, getUnitBySeq, listScopeChanges, recordEvent, sendOn, setScopeState, type Db, type ScopeChange } from "./store.js";

export interface RescopeInput {
  keep: { n: number; text: string | null }[];
  drop: number[];
  reason: string;
}

export interface CoverageInput {
  change: number;
  covers: { outcome: number; by: string; why?: string | undefined }[];
}

// Every outcome of the unit's acceptance is kept (as it stands or reworded) or dropped, exactly once, and a unit that keeps none is dropped, not narrowed.
export function checkRescope(unit: Unit, d: RescopeInput): string | null {
  const total = unit.acceptance.length;
  const seen = new Map<number, string>();
  for (const [kind, ns] of [
    ["--keep", d.keep.map((k) => k.n)],
    ["--drop", d.drop],
  ] as const)
    for (const n of ns) {
      if (n > total) return `${kind} ${n}: the unit has ${total} acceptance outcomes`;
      if (seen.has(n)) return `outcome ${n} is named twice (${seen.get(n)} and ${kind}); name each once`;
      seen.set(n, kind);
    }
  const missing = unit.acceptance.map((_, i) => i + 1).filter((n) => !seen.has(n));
  if (missing.length) return `say what happens to outcome ${missing.join(", ")}: --keep <n> or --drop <n> for each of the unit's ${total}`;
  return null;
}

const numbered = (items: string[]) => items.map((t, i) => `  ${i + 1}. ${t}`).join("\n");

// The lead's proposal becomes a question to the developer, with the old and the new acceptance in it; the unit waits for the answer.
export function proposeRescope(db: Db, unit: Unit, d: RescopeInput): ScopeChange {
  const next = d.keep.map((k) => ({ from: k.n, text: k.text ?? unit.acceptance[k.n - 1]! }));
  const dropped = d.drop.map((n) => ({ n, outcome: unit.acceptance[n - 1]! }));
  const question = `U${unit.seq}'s unit lead proposes narrowing what the unit must do.

${d.reason}

Now:
${numbered(unit.acceptance)}

Narrowed to:
${numbered(next.map((k) => k.text))}

Dropped: ${dropped.length ? dropped.map((x) => `${x.n}`).join(", ") : "nothing (only reworded)"}. ${
    dropped.length ? "The planner then gives each dropped outcome an owner before the unit goes to the judge." : ""
  }`.trim();
  const gateId = addGate(db, { projectId: unit.projectId, unitId: unit.id, kind: "lead", question, options: ["agree", "disagree"] });
  return addScopeChange(db, { projectId: unit.projectId, unitId: unit.id, gateId, reason: d.reason, old: unit.acceptance, next, dropped });
}

// Scope changes the developer agreed to that the planner has not yet covered.
export const awaitingPlanner = (db: Db, projectId: ProjectId): ScopeChange[] => listScopeChanges(db, { projectId, state: "agreed" });

// What the planner must say for every agreed change: for each dropped outcome, which unit now owns it, or that none needs to and why.
export function coverageProblem(db: Db, projectId: ProjectId, coverage: CoverageInput[], addedKeys: ReadonlySet<string>): string | null {
  for (const change of awaitingPlanner(db, projectId)) {
    const unit = getUnit(db, change.unitId);
    const said = coverage.find((c) => c.change === change.id);
    if (!said)
      return `scope change ${change.id} (U${unit.seq}) was agreed by the developer: add scope: [{ "change": ${change.id}, "covers": [{ "outcome": <n>, "by": "<unit>|none", "why": "…" }] }] with one entry for each dropped outcome (${change.dropped.map((x) => x.n).join(", ") || "none dropped"})`;
    for (const x of change.dropped) {
      const c = said.covers.find((y) => y.outcome === x.n);
      if (!c) return `scope change ${change.id}: say who owns dropped outcome ${x.n} ("${x.outcome}") or that nobody needs to`;
      if (c.by === "none") {
        if (!c.why?.trim()) return `scope change ${change.id}: outcome ${x.n} has no owner, so say why none is needed (why)`;
      } else if (/^U\d+$/.test(c.by)) {
        let owner: Unit;
        try {
          owner = getUnitBySeq(db, projectId, Number(c.by.slice(1)));
        } catch {
          return `scope change ${change.id}: ${c.by} does not exist in this project`;
        }
        if (owner.id === unit.id) return `scope change ${change.id}: outcome ${x.n} cannot be owned by U${unit.seq}, which just dropped it`;
        if (owner.state === "dropped") return `scope change ${change.id}: ${c.by} was dropped and cannot own outcome ${x.n}`;
      } else if (!addedKeys.has(c.by)) return `scope change ${change.id}: "${c.by}" is neither a unit in this project (U12) nor one added in this plan`;
    }
    const known = new Set(change.dropped.map((x) => x.n));
    const extra = said.covers.find((y) => !known.has(y.outcome));
    if (extra) return `scope change ${change.id}: outcome ${extra.outcome} was not dropped`;
  }
  return null;
}

// The plan that covered the dropped outcomes is applied: the change is done, and the unit goes on to the judge when it has work to judge,
// or back to its lead when it has none.
export function finishScopeChanges(db: Db, projectId: ProjectId, coverage: CoverageInput[], owner: (by: string) => string): void {
  for (const change of awaitingPlanner(db, projectId)) {
    const said = coverage.find((c) => c.change === change.id)!;
    setScopeState(
      db,
      change.id,
      "applied",
      said.covers.map((c) => ({ outcome: c.outcome, by: owner(c.by), why: c.why ?? "" })),
    );
    recordEvent(db, "scope.applied", { projectId, unitId: change.unitId }, { change: change.id, covers: said.covers });
    sendOn(db, change);
  }
}
