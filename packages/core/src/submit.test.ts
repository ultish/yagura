import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectId, RepoId } from "./domain.js";
import { PlanRejected } from "./plan.js";
import { submitUnits, SubmitInvalid } from "./submit.js";
import { addProject, addRepo, getUnit, getUnitBySeq, listUnits, openStore, setProjectState, type Db } from "./store.js";

let db: Db;

beforeEach(() => {
  db = openStore(":memory:");
  addRepo(db, { id: "svc", url: "file:///svc", defaultBranch: "main" });
  addRepo(db, { id: "lib", url: "file:///lib", defaultBranch: "main" });
  addProject(db, { id: "billing" as ProjectId, name: "B", goal: "g", predicate: "x", repos: ["svc" as RepoId] });
  addProject(db, { id: "tools" as ProjectId, name: "T", goal: "g", predicate: "x", repos: ["lib" as RepoId] });
});

const unit = (key: string, repo: string, extra: Record<string, unknown> = {}) => ({
  key,
  repo,
  title: `do ${key}`,
  goal: `do ${key}`,
  acceptance: [`${key} works`],
  ...extra,
});

describe("submitUnits", () => {
  it("adds units to the project in order, wiring after between them and across projects", () => {
    const r = submitUnits(db, [
      { project: "tools", units: [unit("fix-lib", "lib")] },
      { project: "billing", units: [unit("a", "svc", { after: ["tools/fix-lib"] }), unit("b", "svc", { after: ["a"] })] },
    ]);
    expect(r).toEqual({ tools: ["U1"], billing: ["U1", "U2"] });
    const waitsFor = (p: string, seq: number) => getUnitBySeq(db, p as ProjectId, seq).after.map((id) => getUnit(db, id).title);
    expect(waitsFor("billing", 1)).toEqual(["do fix-lib"]);
    expect(waitsFor("billing", 2)).toEqual(["do a"]);
  });

  it("takes after on an existing unit as U3 or project/U3", () => {
    submitUnits(db, [{ project: "tools", units: [unit("old", "lib")] }]);
    submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { after: ["tools/U1"] })] }]);
    expect(getUnitBySeq(db, "billing" as ProjectId, 1).after).toEqual([getUnitBySeq(db, "tools" as ProjectId, 1).id]);
  });

  it("refuses an after on a later unit, in this project or another, and adds nothing", () => {
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { after: ["b"] }), unit("b", "svc")] }])).toThrow(SubmitInvalid);
    expect(() =>
      submitUnits(db, [
        { project: "billing", units: [unit("a", "svc", { after: ["tools/later"] })] },
        { project: "tools", units: [unit("later", "lib")] },
      ]),
    ).toThrow(/later/);
    expect(listUnits(db, "billing" as ProjectId)).toHaveLength(0);
    expect(listUnits(db, "tools" as ProjectId)).toHaveLength(0);
  });

  it("refuses an after on an unknown unit", () => {
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { after: ["nope"] })] }])).toThrow(/nope/);
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { after: ["tools/nope"] })] }])).toThrow(/tools\/nope/);
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { after: ["U9"] })] }])).toThrow(PlanRejected);
  });

  it("refuses an unknown project, a repo outside the project, and an over-long title", () => {
    expect(() => submitUnits(db, [{ project: "ghost", units: [unit("a", "svc")] }])).toThrow(/ghost/);
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "lib")] }])).toThrow(PlanRejected);
    expect(() => submitUnits(db, [{ project: "billing", units: [unit("a", "svc", { title: "x".repeat(101) })] }])).toThrow(SubmitInvalid);
  });

  it("reopens a closed project", () => {
    setProjectState(db, "billing" as ProjectId, "closed");
    submitUnits(db, [{ project: "billing", units: [unit("a", "svc")] }]);
    expect(db.prepare("SELECT state FROM projects WHERE id = 'billing'").get()).toEqual({ state: "active" });
  });
});
