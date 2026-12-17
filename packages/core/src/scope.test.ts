import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { applyDelta, PlanDelta, PlanRejected } from "./plan.js";
import { pendingWake } from "./lead.js";
import { unitStory } from "./story.js";
import { generateStatus } from "./status.js";
import { tellLead } from "./notes.js";
import { DecisionRecord, recordProblem } from "./records.js";
import { checkRescope, proposeRescope } from "./scope.js";
import { readiness } from "./schedule.js";
import {
  addProject,
  addRepo,
  answerGate,
  createAttempt,
  dismissGate,
  getUnit,
  getUnitBySeq,
  listGates,
  listScopeChanges,
  openStore,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";

let db: Db;
const project = "p" as ProjectId;
const delta = (d: Record<string, unknown>): PlanDelta => PlanDelta.parse(d);
const unit = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  repo: "svc",
  title: `do ${key}`,
  goal: `do ${key}`,
  acceptance: [`${key} works`],
  ...extra,
});

// U1 has three outcomes and a worker that handed off done, so it can go to a judge; it is stuck, as it is when its lead has a question.
function stuckUnit(): UnitId {
  applyDelta(db, project, delta({ add: [unit("a", { acceptance: ["one", "two", "three"] })] }), null);
  const u = getUnitBySeq(db, project, 1);
  transitionUnit(db, u.id, "building");
  const attempt = createAttempt(db, u.id, "claude", null);
  updateAttempt(db, attempt.id, { role: "worker", state: "handed_off", handoffStatus: "done", headSha: "abc1234" as never });
  transitionUnit(db, u.id, "judging", { attempt: 1 });
  transitionUnit(db, u.id, "stuck");
  return u.id;
}

beforeEach(() => {
  db = openStore(":memory:");
  addRepo(db, { id: "svc", url: "file:///svc", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["svc" as RepoId] });
});

describe("rescope", () => {
  it("makes the lead name every acceptance outcome once", () => {
    const u = getUnitBySeq(db, project, (applyDelta(db, project, delta({ add: [unit("a", { acceptance: ["one", "two", "three"] })] }), null), 1));
    const ok = {
      keep: [
        { n: 1, text: null },
        { n: 2, text: "two, reworded" },
      ],
      drop: [3],
      reason: "too big",
    };
    expect(checkRescope(u, ok)).toBeNull();
    expect(checkRescope(u, { ...ok, drop: [] })).toMatch(/say what happens to outcome 3/);
    expect(checkRescope(u, { ...ok, drop: [2] })).toMatch(/outcome 2 is named twice/);
    expect(checkRescope(u, { ...ok, drop: [4] })).toMatch(/the unit has 3 acceptance outcomes/);
  });

  it("holds the unit on the developer's question, then rewrites the acceptance when they agree and waits for the planner", () => {
    const id = stuckUnit();
    transitionUnit(db, id, "waiting");
    const change = proposeRescope(db, getUnitBySeq(db, project, 1), {
      keep: [
        { n: 1, text: null },
        { n: 2, text: "two, narrowed" },
      ],
      drop: [3],
      reason: "too big for a round",
    });
    const gate = listGates(db, project, "open")[0]!;
    expect(gate).toMatchObject({ kind: "lead", options: ["agree", "disagree"], unitId: id });
    expect(gate.question).toMatch(/Narrowed to:\n {2}1\. one\n {2}2\. two, narrowed/);
    expect(readiness(db, project).ready).toEqual([]);
    transitionUnit(db, id, "stuck");
    const story = unitStory(db, { home: "/nonexistent" } as never, getUnit(db, id));
    expect(story.scope).toMatchObject({ id: change.id, reason: "too big for a round", dropped: [{ n: 3, outcome: "three" }] });
    expect(story.now.detail).toContain("Its unit lead proposes narrowing this unit: too big for a round");

    answerGate(db, gate.id, "agree");
    expect(getUnitBySeq(db, project, 1)).toMatchObject({ state: "stuck", acceptance: ["one", "two, narrowed"] });
    expect(listScopeChanges(db, { unitId: id })).toMatchObject([{ id: change.id, state: "agreed" }]);

    const status = generateStatus(db, { home: "/nonexistent" } as never, project, 0);
    expect(status).toMatch(/SCOPE CHANGE 1: the developer agreed to narrow U1\. Its acceptance now reads:\n {4}1\. one\n {4}2\. two, narrowed/);
    expect(status).toMatch(/Dropped, each needs an owner in your plan's scope\[\] \(change 1\):\n {4}outcome 3: three/);
    expect(status).toContain("The unit lead's reason: too big for a round");

    expect(() => applyDelta(db, project, delta({}), null)).toThrow(/scope change 1.*add scope/);
    expect(() => applyDelta(db, project, delta({ scope: [{ change: 1, covers: [{ outcome: 3, by: "none" }] }] }), null)).toThrow(/say why none is needed/);
    expect(() => applyDelta(db, project, delta({ scope: [{ change: 1, covers: [{ outcome: 3, by: "U1" }] }] }), null)).toThrow(/cannot be owned by U1/);
    expect(() => applyDelta(db, project, delta({ scope: [{ change: 1, covers: [{ outcome: 3, by: "U9" }] }] }), null)).toThrow(/U9 does not exist/);
    expect(getUnitBySeq(db, project, 1).state).toBe("stuck");

    applyDelta(db, project, delta({ add: [unit("follow")], scope: [{ change: 1, covers: [{ outcome: 3, by: "follow" }] }] }), null);
    expect(listScopeChanges(db, { unitId: id })).toMatchObject([{ state: "applied", coverage: [{ outcome: 3, by: "U2" }] }]);
    expect(getUnitBySeq(db, project, 1).state).toBe("judging");
  });

  it("leaves the acceptance alone when the developer refuses, and when the question is dismissed", () => {
    const id = stuckUnit();
    proposeRescope(db, getUnitBySeq(db, project, 1), { keep: [{ n: 1, text: null }], drop: [2, 3], reason: "r" });
    answerGate(db, listGates(db, project, "open")[0]!.id, "disagree");
    expect(listScopeChanges(db, { unitId: id })[0]!.state).toBe("refused");
    expect(getUnitBySeq(db, project, 1).acceptance).toEqual(["one", "two", "three"]);

    proposeRescope(db, getUnitBySeq(db, project, 1), { keep: [{ n: 1, text: null }], drop: [2, 3], reason: "r" });
    dismissGate(db, listGates(db, project, "open")[0]!.id);
    expect(listScopeChanges(db, { unitId: id })[1]!.state).toBe("withdrawn");
  });

  it("applies a rewording at once, since nothing was dropped for the planner to own", () => {
    const id = stuckUnit();
    proposeRescope(db, getUnitBySeq(db, project, 1), {
      keep: [
        { n: 1, text: "one, clearer" },
        { n: 2, text: null },
        { n: 3, text: null },
      ],
      drop: [],
      reason: "unclear",
    });
    answerGate(db, listGates(db, project, "open")[0]!.id, "agree");
    expect(listScopeChanges(db, { unitId: id })[0]!.state).toBe("applied");
    expect(getUnitBySeq(db, project, 1)).toMatchObject({ state: "judging", acceptance: ["one, clearer", "two", "three"] });
  });

  it("is rejected as a plan error, not a crash, when the delta names a change that was not agreed", () => {
    expect(() => applyDelta(db, project, delta({ scope: [{ change: 7, covers: [] }] }), null)).not.toThrow(PlanRejected);
  });

  it("lets the developer write to the lead in any state, and the lead pass it on with tell but not start a worker", () => {
    applyDelta(db, project, delta({ add: [unit("a")] }), null);
    const id = getUnitBySeq(db, project, 1).id;
    transitionUnit(db, id, "building");
    const worker = createAttempt(db, id, "claude", null);
    updateAttempt(db, worker.id, { role: "worker", state: "running" });
    tellLead(db, getUnit(db, id), "cut this down, it is taking too long", true);
    expect(pendingWake(db, getUnit(db, id))).toBeNull();

    updateAttempt(db, worker.id, { state: "handed_off" });
    const wake = pendingWake(db, getUnit(db, id));
    expect(wake).toMatchObject({ trigger: "message" });
    expect(wake!.detail).toMatch(/narrow this unit's scope: cut this down/);

    const decide = (action: string) => DecisionRecord.parse({ action, reason: "r", note: "n" });
    expect(recordProblem(db, worker.id, "decision", decide("resume"))).toMatch(/the unit is building.*use tell/);
    expect(recordProblem(db, worker.id, "decision", decide("tell"))).toBeNull();
  });
});
