import { beforeEach, describe, expect, it } from "vitest";
import type { Attempt, ProjectId, RepoId, Role, UnitId } from "./domain.js";
import { escalatedAt, judgeRejections, workerModel } from "./escalation.js";
import { putRecord } from "./records.js";
import { addProject, addRepo, addUnit, createAttempt, openStore, updateAttempt, type Db } from "./store.js";

let db: Db;
let unit: UnitId;

beforeEach(() => {
  db = openStore(":memory:");
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: "p" as ProjectId, name: "P", goal: "g", predicate: "p", repos: ["r" as RepoId] });
  unit = addUnit(db, { projectId: "p" as ProjectId, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["x"], timeboxSeconds: 60, maxAttempts: 2 }).id;
});

function attempt(role: Role, state: Attempt["state"], verdict?: "approve" | "changes"): Attempt {
  const a = createAttempt(db, unit, "claude", null);
  updateAttempt(db, a.id, { role, state });
  if (verdict)
    putRecord(db, a.id, "judge", "", {
      verdict,
      runs: [],
      findings: verdict === "changes" ? ["a.ts:1 wrong"] : [],
      stalePages: [],
      question: null,
      afterCi: false,
    });
  return a;
}

describe("judgeRejections", () => {
  it("counts the judge's changes verdicts and nothing else", () => {
    attempt("worker", "handed_off");
    attempt("judge", "handed_off", "changes");
    attempt("worker", "failed");
    attempt("worker", "stopped");
    attempt("judge", "handed_off", "approve");
    attempt("worker", "handed_off");
    attempt("judge", "handed_off", "changes");
    expect(judgeRejections(db, unit)).toBe(2);
  });

  it("counts only the rejections before an attempt when asked", () => {
    const first = attempt("worker", "handed_off");
    attempt("judge", "handed_off", "changes");
    const second = attempt("worker", "handed_off");
    attempt("judge", "handed_off", "changes");
    expect(judgeRejections(db, unit, first.n)).toBe(0);
    expect(judgeRejections(db, unit, second.n)).toBe(1);
  });
});

describe("workerModel", () => {
  const set = { model: "cheap", expert: "smart", after: 2 };
  it("stays on the default model below the threshold and goes to the expert at it", () => {
    expect([0, 1, 2, 3, 7].map((n) => workerModel(n, set))).toEqual(["cheap", "cheap", "smart", "smart", "smart"]);
  });
  it("never changes the model while no expert model is set", () => {
    expect([0, 2, 9].map((n) => workerModel(n, { ...set, expert: null }))).toEqual(["cheap", "cheap", "cheap"]);
    expect(workerModel(5, { model: null, expert: null, after: 2 })).toBeNull();
  });
  it("reports whether a round runs on the expert model", () => {
    expect([1, 2].map((n) => escalatedAt(n, set))).toEqual([false, true]);
    expect(escalatedAt(5, { ...set, expert: null })).toBe(false);
  });
});
