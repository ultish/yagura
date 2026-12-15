import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { dropUnit } from "./drop.js";
import { Engine } from "./engine.js";
import { pendingWake } from "./lead.js";
import { layout } from "./paths.js";
import { generateStatus } from "./status.js";
import {
  addGate,
  addProject,
  addRepo,
  addUnit,
  answerGate,
  dismissGate,
  getUnit,
  listGates,
  openStore,
  setProjectState,
  transitionUnit,
  type Db,
} from "./store.js";

let db: Db;
let boot: Bootstrap;
const project = "p" as ProjectId;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "yagura-dismiss-"));
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "svc", url: "file:///svc", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["svc" as RepoId] });
});

const newUnit = (): UnitId =>
  addUnit(db, { projectId: project, type: "work", repoId: "svc" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 3 }).id;
const events = (type: string) =>
  (db.prepare("SELECT data_json FROM events WHERE type = ? ORDER BY id").all(type) as { data_json: string }[]).map((e) => JSON.parse(e.data_json));

describe("dismissing a gate", () => {
  it("cancels a gate with no options and no unit, and records that the developer dismissed it", () => {
    const id = addGate(db, { projectId: project, kind: "planner", question: "Postgres or SQLite?", options: [] });
    expect(dismissGate(db, id)).toMatchObject({ id, state: "cancelled" });
    expect(listGates(db, project, "open")).toEqual([]);
    expect(events("gate.cancelled")).toEqual([{ gate: id, kind: "planner", by: "developer", reason: "the developer dismissed it" }]);
  });

  it("cancels a gate that has preset options without answering it", () => {
    const id = addGate(db, { projectId: project, kind: "report", question: "done", options: ["seen"], defaultOption: "seen" });
    dismissGate(db, id);
    expect(listGates(db, project).map((g) => [g.state, g.answer])).toEqual([["cancelled", null]]);
  });

  it("refuses a gate that is already answered or cancelled", () => {
    const a = addGate(db, { projectId: project, kind: "question", question: "q", options: [] });
    answerGate(db, a, "yes");
    expect(() => dismissGate(db, a)).toThrow("gate " + a + " is answered");
    const b = addGate(db, { projectId: project, kind: "question", question: "q", options: [] });
    dismissGate(db, b);
    expect(() => dismissGate(db, b)).toThrow("gate " + b + " is cancelled");
  });

  it("tells the planner at its next round that the question was dismissed", () => {
    const id = addGate(db, { projectId: project, kind: "planner", question: "Postgres or SQLite?", options: ["a", "b"], defaultOption: "a" });
    dismissGate(db, id);
    expect(generateStatus(db, boot, project, 0)).toContain(`- gate ${id} dismissed by the developer without an answer: Postgres or SQLite?`);
  });

  it("wakes the unit lead of a stuck unit, saying its question was dismissed", () => {
    const u = newUnit();
    transitionUnit(db, u, "building");
    transitionUnit(db, u, "stuck", { reason: "stuck" });
    const id = addGate(db, { projectId: project, unitId: u, kind: "lead", question: "why?", options: [] });
    expect(pendingWake(db, getUnit(db, u))).toBeNull();
    dismissGate(db, id);
    expect(pendingWake(db, getUnit(db, u))).toMatchObject({ trigger: "developer", detail: expect.stringContaining("dismissed your question") });
  });

  it("keeps a dismissed phase gate held: the project stays framing and no new gate opens", async () => {
    const before = "before" as ProjectId;
    addProject(db, { id: before, name: "B", goal: "g", predicate: "x", repos: ["svc" as RepoId] });
    const later = "later" as ProjectId;
    addProject(db, { id: later, name: "L", goal: "g", predicate: "x", repos: ["svc" as RepoId], after: [before], phaseGate: true });
    setProjectState(db, before, "closed");
    const engine = new Engine({ db, boot, adapters: {}, cli: [] }, { projectId: later, tickMs: 50 });
    await engine.tick();
    const [gate] = listGates(db, later, "open");
    expect(gate!.kind).toBe("phase");
    dismissGate(db, gate!.id);
    await engine.tick();
    await engine.tick();
    expect(listGates(db, later).map((g) => g.state)).toEqual(["cancelled"]);
    expect(db.prepare("SELECT state FROM projects WHERE id = ?").get(later)).toEqual({ state: "framing" });
  });
});

describe("dropping a unit", () => {
  it("cancels every open gate tied to it, whatever the kind, and leaves other gates open", async () => {
    const u = newUnit();
    const ids = ["land", "lead", "question", "planner", "phase", "report"].map((kind) =>
      addGate(db, { projectId: project, unitId: u, kind, question: kind, options: kind === "land" ? ["land", "hold"] : [] }),
    );
    const other = addGate(db, { projectId: project, kind: "planner", question: "unrelated", options: [] });
    await dropUnit(db, u, "not needed");
    expect(listGates(db, project).map((g) => [g.id, g.state])).toEqual([...ids.map((id) => [id, "cancelled"]), [other, "open"]]);
    expect(events("gate.cancelled").map((e) => e.reason)).toEqual(Array(ids.length).fill("the developer dropped the unit"));
  });

  it("does not wake the planner or lead for a gate the drop cancelled", async () => {
    const u = newUnit();
    addGate(db, { projectId: project, unitId: u, kind: "planner", question: "q", options: [] });
    await dropUnit(db, u);
    expect(generateStatus(db, boot, project, 0)).not.toContain("dismissed by the developer");
  });
});
