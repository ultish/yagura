import type { DisagreementAction, DisagreementState, IsoTime, ProjectId, RepoId, Unit, UnitId } from "./domain.js";
import { addDeveloperNote } from "./notes.js";
import { getProject, getUnit, now, recordEvent, setProjectState, type Db } from "./store.js";

// The developer can disagree with any recorded decision. A work unit that has not merged fixes it itself; a finished one
// gets a follow-up unit from the planner (trunk is never rewritten); a note is only shown to later verifiers of the repo.
export interface Disagreement {
  id: number;
  projectId: ProjectId;
  unitId: UnitId;
  ref: string;
  about: string;
  reason: string;
  action: DisagreementAction;
  state: DisagreementState;
  followUpUnitId: UnitId | null;
  createdAt: IsoTime;
}

const toDisagreement = (r: Record<string, unknown>): Disagreement => ({
  id: r.id as number,
  projectId: r.project_id as ProjectId,
  unitId: r.unit_id as UnitId,
  ref: r.ref as string,
  about: r.about as string,
  reason: r.reason as string,
  action: r.action as DisagreementAction,
  state: r.state as DisagreementState,
  followUpUnitId: (r.follow_up_unit_id as UnitId | null) ?? null,
  createdAt: r.created_at as IsoTime,
});

export class DisagreementInvalid extends Error {}

const HELD = "The unit is paused: nothing acts on it until you resume it.";

function fixOutcome(unit: Unit): string {
  if (unit.heldAt) return HELD;
  if (unit.state === "ready" || unit.state === "stuck") return "The unit lead is woken to act on it.";
  if (unit.state === "building" || unit.state === "judging")
    return "The running worker or judge gets it as a message. If it cannot, the next agent's brief carries it.";
  return "The next agent's brief carries it.";
}

export interface DisagreementChoices {
  // The first is the one a form selects.
  choices: DisagreementAction[];
  fix: string | null;
}

export function disagreementChoices(unit: Unit): DisagreementChoices {
  if (unit.type === "work" && unit.state !== "merged" && unit.state !== "dropped") return { choices: ["fix", "note"], fix: fixOutcome(unit) };
  return { choices: ["follow-up", "note"], fix: null };
}

// `canMessage` is for a fix, which reaches the unit as a developer's note does; `delivery` says what became of it.
export function recordDisagreement(
  db: Db,
  d: { unitId: UnitId; ref: string; about: string; reason: string; action: DisagreementAction },
  canMessage: (harness: string) => boolean,
): Disagreement & { delivery: string | null } {
  const unit = getUnit(db, d.unitId);
  if (!disagreementChoices(unit).choices.includes(d.action))
    throw new DisagreementInvalid(`U${unit.seq} is ${unit.state}; you can ${disagreementChoices(unit).choices.join(" or ")}, not ${d.action}`);
  if (!d.reason.trim()) throw new DisagreementInvalid("say why you disagree");
  if (!d.about.trim() || !d.ref.trim()) throw new DisagreementInvalid("say what you disagree with");
  const id = Number(
    db
      .prepare("INSERT INTO disagreements (project_id, unit_id, ref, about, reason, action, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(unit.projectId, unit.id, d.ref, d.about.trim(), d.reason.trim(), d.action, d.action === "follow-up" ? "open" : "noted", now()).lastInsertRowid,
  );
  recordEvent(db, "disagreement.recorded", { projectId: unit.projectId, unitId: unit.id }, { disagreement: id, action: d.action, about: d.about });
  // A closed project has no planner or unit lead running to act on it.
  if (d.action !== "note" && getProject(db, unit.projectId).state === "closed") setProjectState(db, unit.projectId, "active");
  if (d.action !== "fix") return { ...getDisagreement(db, id), delivery: null };
  const note = addDeveloperNote(db, unit, `I disagree with this, and want it fixed in this unit:\n${d.about.trim()}\n\nWhy: ${d.reason.trim()}`, canMessage);
  return { ...getDisagreement(db, id), delivery: unit.heldAt ? HELD : note.delivery.text };
}

export function getDisagreement(db: Db, id: number): Disagreement {
  const r = db.prepare("SELECT * FROM disagreements WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`disagreement ${id} not found`);
  return toDisagreement(r);
}

export function listDisagreements(db: Db, where: { projectId?: ProjectId; unitId?: UnitId; state?: DisagreementState }): Disagreement[] {
  const filters = (
    [
      ["project_id", where.projectId],
      ["unit_id", where.unitId],
      ["state", where.state],
    ] as const
  ).filter(([, v]) => v !== undefined);
  const clauses = filters.map(([c]) => `${c} = ?`);
  const args = filters.map(([, v]) => v);
  return (
    db.prepare(`SELECT * FROM disagreements ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY id`).all(...args) as Record<string, unknown>[]
  ).map(toDisagreement);
}

// What later verifiers of a repo read: the developer's notes on how earlier ones judged, newest first.
export function verifierNotes(db: Db, repoId: RepoId, limit = 10): string[] {
  return (
    db
      .prepare(
        `SELECT d.about, d.reason, u.seq, u.project_id FROM disagreements d JOIN units u ON u.id = d.unit_id
         WHERE u.repo_id = ? ORDER BY d.id DESC LIMIT ?`,
      )
      .all(repoId, limit) as { about: string; reason: string; seq: number; project_id: string }[]
  ).map((r) => `On ${r.project_id}/U${r.seq}, about ${r.about}: ${r.reason}`);
}

export function markPlanned(db: Db, id: number, followUpUnitId: UnitId): void {
  db.prepare("UPDATE disagreements SET state = 'planned', follow_up_unit_id = ? WHERE id = ?").run(followUpUnitId, id);
}
