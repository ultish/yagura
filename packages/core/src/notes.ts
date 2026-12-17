import { NOTE_OVERRIDE } from "./brief.js";
import type { AttemptId, IsoTime, Unit, UnitId } from "./domain.js";
import { askLead } from "./lead.js";
import { getRecord } from "./records.js";
import { addSteer, getSteer, SteerRefused } from "./steer.js";
import { getUnit, insertDeveloperNote, listAttempts, recordEvent, type Db } from "./store.js";

export class NoteRefused extends Error {}

export type NoteRoute = "saved" | "steer" | "lead" | "lead-busy";
export type NoteDeliveryKind = "saved" | "sent" | "delivered" | "undelivered" | "lead" | "lead-busy";

export interface DeveloperNote {
  id: number;
  unitId: UnitId;
  body: string;
  createdAt: IsoTime;
  delivery: { kind: NoteDeliveryKind; text: string };
}

type Row = {
  id: number;
  unit_id: UnitId;
  body: string;
  route: NoteRoute;
  steer_id: number | null;
  attempt_id: number | null;
  reason: string | null;
  created_at: IsoTime;
};

function delivery(db: Db, r: Row): DeveloperNote["delivery"] {
  const who = r.attempt_id ? (db.prepare("SELECT role, agent_no FROM attempts WHERE id = ?").get(r.attempt_id) as { role: string; agent_no: number }) : null;
  const agent = who ? `${who.role} A${who.agent_no}` : "the agent";
  const later = "It is in every later brief.";
  if (r.route === "lead") return { kind: "lead", text: "Given to the unit lead." };
  if (r.route === "lead-busy") return { kind: "lead-busy", text: "The unit lead is deciding now; it is woken again with this note once it is done." };
  if (r.route === "steer" && r.steer_id) {
    const steer = getSteer(db, r.steer_id);
    if (steer.state === "delivered") return { kind: "delivered", text: `Sent to the running ${agent}, which has read it. ${later}` };
    if (steer.state === "undelivered")
      return { kind: "undelivered", text: `Could not be delivered to ${agent}: ${steer.reason ?? "it ended first"}. ${later}` };
    return { kind: "sent", text: `Sent to the running ${agent}; waiting for it to read it. ${later}` };
  }
  if (r.reason) return { kind: "undelivered", text: `Could not be sent to ${agent}: ${r.reason}. ${later}` };
  return { kind: "saved", text: "Saved for the next agent." };
}

const toNote = (db: Db, r: Row): DeveloperNote => ({ id: r.id, unitId: r.unit_id, body: r.body, createdAt: r.created_at, delivery: delivery(db, r) });

export function listDeveloperNotes(db: Db, unitId: UnitId): DeveloperNote[] {
  return (db.prepare("SELECT * FROM developer_notes WHERE unit_id = ? ORDER BY id").all(unitId) as Row[]).map((r) => toNote(db, r));
}

function insert(db: Db, unit: Unit, body: string, fields: { route?: NoteRoute; steer_id?: number; attempt_id?: number; reason?: string } = {}): DeveloperNote {
  const id = insertDeveloperNote(db, unit, body, { route: "saved", ...fields });
  return toNote(db, db.prepare("SELECT * FROM developer_notes WHERE id = ?").get(id) as Row);
}

// The developer writes to the unit's lead, which decides what the worker and judge are told. `narrow` asks it to propose a smaller scope.
export function tellLead(db: Db, unit: Unit, body: string, narrow = false): DeveloperNote {
  if (!body.trim()) throw new NoteRefused("the message is empty");
  const fresh = getUnit(db, unit.id);
  if (fresh.type !== "work") throw new NoteRefused(`U${fresh.seq} is a planning round; only a work unit has a unit lead`);
  if (fresh.state === "merged" || fresh.state === "dropped") throw new NoteRefused(`U${fresh.seq} is ${fresh.state}; its unit lead has nothing left to decide`);
  const note = insert(db, fresh, body, { route: "lead" });
  recordEvent(
    db,
    "lead.wake",
    { projectId: fresh.projectId, unitId: fresh.id },
    {
      note: narrow
        ? `The developer asks you to narrow this unit's scope: ${body}\nPropose it with rescope; they approve the exact outcomes before anything changes.`
        : body,
    },
  );
  return listDeveloperNotes(db, fresh.id).find((n) => n.id === note.id)!;
}

// The developer corrects a unit: kept verbatim, then delivered by what the unit is doing. `canMessage` says whether a harness takes messages while it runs.
export function addDeveloperNote(db: Db, unit: Unit, body: string, canMessage: (harness: string) => boolean): DeveloperNote {
  if (!body.trim()) throw new NoteRefused("the note is empty");
  const fresh = getUnit(db, unit.id);
  if (fresh.type !== "work") throw new NoteRefused(`U${fresh.seq} is a planning round; only a work unit takes a note`);
  if (fresh.state === "merged" || fresh.state === "dropped") throw new NoteRefused(`U${fresh.seq} is ${fresh.state}; a note cannot change it`);
  if (fresh.state === "ready" || fresh.state === "stuck") {
    const note = insert(db, fresh, body);
    const refused = askLead(db, fresh, body);
    if (refused) {
      recordEvent(db, "lead.wake", { projectId: fresh.projectId, unitId: fresh.id }, { note: body });
      db.prepare("UPDATE developer_notes SET route = 'lead-busy' WHERE id = ?").run(note.id);
    } else db.prepare("UPDATE developer_notes SET route = 'lead' WHERE id = ?").run(note.id);
    return listDeveloperNotes(db, fresh.id).find((n) => n.id === note.id)!;
  }
  const running = listAttempts(db, fresh.id)
    .filter((a) => a.state === "running" && (a.role === "worker" || a.role === "judge"))
    .at(-1);
  if (!running) return insert(db, fresh, body);
  if (!canMessage(running.harness))
    return insert(db, fresh, body, { attempt_id: running.id, reason: `${running.harness} agents cannot take messages while they run` });
  try {
    const steer = addSteer(db, running.id as AttemptId, `${NOTE_OVERRIDE}\n\n${body}`);
    return insert(db, fresh, body, { route: "steer", steer_id: steer.id, attempt_id: running.id });
  } catch (e) {
    if (e instanceof SteerRefused) return insert(db, fresh, body, { attempt_id: running.id, reason: e.message });
    throw e;
  }
}

// What a brief carries: every note the developer gave the unit, and a record that this agent's brief had them.
export function notesForBrief(db: Db, unitId: UnitId, attemptId: AttemptId): string[] {
  const notes = listDeveloperNotes(db, unitId);
  const mark = db.prepare("INSERT OR IGNORE INTO attempt_notes (attempt_id, note_id) VALUES (?, ?)");
  for (const n of notes) mark.run(attemptId, n.id);
  return notes.map((n) => n.body);
}

// Notes the judge behind the unit's approval never had, that no unit lead has read and decided on since.
export function unreadNotes(db: Db, unit: Unit): DeveloperNote[] {
  const attempts = listAttempts(db, unit.id);
  const judge = attempts.filter((a) => a.role === "judge" && a.state === "handed_off").at(-1);
  const seenBy = db.prepare("SELECT 1 FROM attempt_notes WHERE attempt_id = ? AND note_id = ?");
  const deciders = attempts.filter((a) => a.role === "lead" && a.state === "handed_off" && getRecord(db, a.id, "decision"));
  return listDeveloperNotes(db, unit.id).filter((n) => !(judge && seenBy.get(judge.id, n.id)) && !deciders.some((l) => seenBy.get(l.id, n.id)));
}
