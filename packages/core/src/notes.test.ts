import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { AttemptId, IsoTime, ProjectId, RepoId, UnitId } from "./domain.js";
import { renderBrief } from "./brief.js";
import { renderJudgeBrief } from "./judge.js";
import { pendingWake } from "./lead.js";
import { addDeveloperNote, listDeveloperNotes, NoteRefused, notesForBrief, unreadNotes } from "./notes.js";
import { layout } from "./paths.js";
import { listSteers } from "./steer.js";
import { addProject, addRepo, addUnit, createAttempt, getUnit, now, openStore, retryUnit, transitionUnit, updateAttempt, type Db } from "./store.js";

const project = "p" as ProjectId;
let db: Db;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "yagura-notes-"));
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
});

const yes = () => true;
const no = () => false;
const workUnit = (to: ("building" | "judging" | "ready" | "stuck")[] = []): UnitId => {
  const id = addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "r" as RepoId,
    goal: "run `pnpm run generate`",
    acceptance: ["a"],
    timeboxSeconds: 60,
    maxAttempts: 3,
  }).id;
  for (const s of to) transitionUnit(db, id, s);
  return id;
};
const runningAttempt = (id: UnitId, role: "worker" | "judge" | "lead"): AttemptId => {
  const a = createAttempt(db, id, "claude", null);
  db.prepare("UPDATE attempts SET role = ? WHERE id = ?").run(role, a.id);
  updateAttempt(db, a.id, { state: "running", startedAt: new Date(Date.now() - 5000).toISOString() as IsoTime });
  return a.id;
};
const add = (id: UnitId, text: string, canMessage: (h: string) => boolean = yes) => addDeveloperNote(db, getUnit(db, id), text, canMessage);

const CORRECTION = "It is `pnpm run codegen`,\n  not generate.\n\nThanks";

describe("a developer's note", () => {
  it("keeps line breaks and backticks exactly, and refuses an empty note", () => {
    const id = workUnit();
    expect(() => add(id, "")).toThrow(NoteRefused);
    expect(() => add(id, " \n\t ")).toThrow(NoteRefused);
    expect(listDeveloperNotes(db, id)).toEqual([]);
    add(id, CORRECTION);
    expect(listDeveloperNotes(db, id).map((n) => n.body)).toEqual([CORRECTION]);
  });

  it("is refused on a merged or dropped unit and on a planning round", () => {
    const merged = workUnit(["building", "judging", "ready"]);
    transitionUnit(db, merged, "merged", { sha: null, unchanged: true });
    const dropped = workUnit();
    transitionUnit(db, dropped, "dropped", { reason: "x" });
    const plan = addUnit(db, { projectId: project, type: "plan", repoId: null, goal: "plan", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 1 }).id;
    for (const id of [merged, dropped, plan]) expect(() => add(id, "hello")).toThrow(NoteRefused);
  });

  it("on a waiting unit is saved for the next agent", () => {
    const id = workUnit();
    const note = add(id, CORRECTION);
    expect(note.delivery).toMatchObject({ kind: "saved", text: "Saved for the next agent." });
    expect(getUnit(db, id).state).toBe("waiting");
  });

  it("on a building unit is sent to the running worker as a message that says it overrides the unit", () => {
    const id = workUnit(["building"]);
    const attempt = runningAttempt(id, "worker");
    const note = add(id, CORRECTION);
    expect(note.delivery.kind).toBe("sent");
    const [steer] = listSteers(db, attempt);
    expect(steer!.body).toContain(CORRECTION);
    expect(steer!.body).toMatch(/overrides? .*goal, acceptance and context/);
  });

  it("on a judging unit is sent to the running judge", () => {
    const id = workUnit(["building", "judging"]);
    const attempt = runningAttempt(id, "judge");
    add(id, "use codegen");
    expect(listSteers(db, attempt).map((s) => s.body)).toEqual([expect.stringContaining("use codegen")]);
  });

  it("is saved with the reason when the running agent cannot take messages", () => {
    const id = workUnit(["building"]);
    const attempt = runningAttempt(id, "worker");
    const note = add(id, "use codegen", no);
    expect(note.delivery.kind).toBe("undelivered");
    expect(note.delivery.text).toContain("Could not");
    expect(note.delivery.text).toContain("every later brief");
    expect(listSteers(db, attempt)).toEqual([]);
    expect(notesForBrief(db, id, createAttempt(db, id, "claude", null).id)).toEqual(["use codegen"]);
  });

  it("says what became of a message the agent never took", () => {
    const id = workUnit(["building"]);
    const attempt = runningAttempt(id, "worker");
    const note = add(id, "use codegen");
    const [steer] = listSteers(db, attempt);
    db.prepare("UPDATE steers SET state = 'undelivered', reason = 'the agent ended first' WHERE id = ?").run(steer!.id);
    const now = listDeveloperNotes(db, id)[0]!;
    expect(note.delivery.kind).toBe("sent");
    expect(now.delivery.kind).toBe("undelivered");
    expect(now.delivery.text).toContain("the agent ended first");
    db.prepare("UPDATE steers SET state = 'delivered' WHERE id = ?").run(steer!.id);
    expect(listDeveloperNotes(db, id)[0]!.delivery.kind).toBe("delivered");
  });

  it("on a ready or stuck unit wakes the unit lead with the note", () => {
    for (const to of [
      ["building", "judging", "ready"],
      ["building", "stuck"],
    ] as const) {
      const id = workUnit([...to]);
      const note = add(id, CORRECTION);
      expect(note.delivery).toMatchObject({ kind: "lead", text: "Given to the unit lead." });
      expect(pendingWake(db, getUnit(db, id))).toMatchObject({ trigger: "developer", detail: expect.stringContaining(CORRECTION) });
    }
  });

  it("on a unit whose lead is already deciding is kept and wakes the lead again afterwards", () => {
    const id = workUnit(["building", "stuck"]);
    const lead = runningAttempt(id, "lead");
    const note = add(id, "use codegen");
    expect(note.delivery.kind).toBe("lead-busy");
    updateAttempt(db, lead, { state: "handed_off", endedAt: now() });
    expect(pendingWake(db, getUnit(db, id))?.detail).toContain("use codegen");
  });

  it("from Retry is kept as a developer's note for the next worker", () => {
    const id = workUnit(["building", "stuck"]);
    retryUnit(db, id, "use `codegen`");
    expect(listDeveloperNotes(db, id).map((n) => n.body)).toEqual(["use `codegen`"]);
    expect(getUnit(db, id).state).toBe("waiting");
  });
});

describe("what each agent's brief says about the notes", () => {
  const OVERRIDE = /override the goal, acceptance and context where they conflict/;

  it("puts them verbatim in the worker brief, with the override rule", () => {
    const text = renderBrief({
      goal: "g",
      repo: { id: "r" as RepoId, worktree: "/w", branch: "b", baseSha: "a".repeat(40) as never },
      context: ["c"],
      notes: [CORRECTION],
      readonly: [],
      acceptance: ["a"],
      environment: "",
      env: {},
      timeboxMinutes: 5,
      forbidden: [],
      method: "m",
      report: "r",
      standing: "",
    });
    expect(text).toContain(`## THE DEVELOPER'S NOTES`);
    expect(text).toMatch(OVERRIDE);
    expect(text).toContain(`\n${CORRECTION}\n`);
  });

  it("puts them verbatim in the judge brief, with the override rule", () => {
    const text = renderJudgeBrief({
      unit: "p/U1",
      goal: "g",
      acceptance: ["a"],
      context: [],
      notes: [CORRECTION],
      spec: null,
      decisions: [],
      checkout: "/c",
      head: "a".repeat(40) as never,
      diffBase: "b".repeat(40) as never,
      timeboxMinutes: 20,
      diff: "",
      environment: "",
      worker: [],
      runs: [],
      ci: "",
      lastRound: [],
      since: null,
      standing: "",
    });
    expect(text).toContain(`## THE DEVELOPER'S NOTES`);
    expect(text).toMatch(OVERRIDE);
    expect(text).toContain(`\n${CORRECTION}\n`);
  });

  it("leaves the section out when there are no notes", () => {
    expect(notesForBrief(db, workUnit(), createAttempt(db, workUnit(), "claude", null).id)).toEqual([]);
  });
});

describe("a note the approving judge did not have", () => {
  const judged = (id: UnitId, state: "handed_off" = "handed_off") => {
    const a = createAttempt(db, id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'judge' WHERE id = ?").run(a.id);
    updateAttempt(db, a.id, { state });
    return a.id;
  };

  it("is unread when it arrived after the judge's brief, and read once a later judge has it", () => {
    const id = workUnit(["building", "judging"]);
    const judge = judged(id);
    notesForBrief(db, id, judge);
    transitionUnit(db, id, "ready");
    add(id, "use codegen");
    expect(unreadNotes(db, getUnit(db, id)).map((n) => n.body)).toEqual(["use codegen"]);
    notesForBrief(db, id, judged(id));
    expect(unreadNotes(db, getUnit(db, id))).toEqual([]);
  });

  it("is not unread when the judge's brief already carried it", () => {
    const id = workUnit(["building", "judging"]);
    add(id, "use codegen");
    notesForBrief(db, id, judged(id));
    transitionUnit(db, id, "ready");
    expect(unreadNotes(db, getUnit(db, id))).toEqual([]);
  });

  it("wakes the unit lead of a ready unit even when the note was saved while the judge ran", () => {
    const id = workUnit(["building", "judging"]);
    notesForBrief(db, id, judged(id));
    add(id, "use codegen");
    transitionUnit(db, id, "ready");
    expect(pendingWake(db, getUnit(db, id))).toMatchObject({ trigger: "developer", detail: expect.stringContaining("use codegen") });
  });
});
