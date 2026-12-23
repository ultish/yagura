import { appendFileSync, cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_SKILLS_DIR, type Bootstrap } from "./config.js";
import { recordDisagreement } from "./disagreements.js";
import type { Attempt, ProjectId, RepoId, Role, UnitId } from "./domain.js";
import { promptHistory, type PromptVersion } from "./prompt-history.js";
import { briefStanding, defaultGuidance, promptPlugin, setPromptText } from "./prompts.js";
import { putRecord } from "./records.js";
import { addProject, addRepo, addUnit, createAttempt, openStore, updateAttempt, type Db } from "./store.js";

let db: Db;
let boot: Bootstrap;
const project = "p" as ProjectId;

beforeEach(() => {
  boot = { home: mkdtempSync(join(tmpdir(), "yagura-history-")), skillsDir: BUNDLED_SKILLS_DIR, bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(":memory:");
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "p", repos: ["r" as RepoId] });
});

const work = () =>
  addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["x"], timeboxSeconds: 60, maxAttempts: 2 }).id;

function ran(unit: UnitId, role: Role, opts: { legacy?: boolean } = {}): Attempt {
  const attempt = createAttempt(db, unit, "claude", null);
  updateAttempt(db, attempt.id, { role, state: "handed_off", startedAt: new Date().toISOString() as Attempt["startedAt"] });
  if (!opts.legacy && role !== "watchman") {
    briefStanding(db, project, role, attempt.id);
    promptPlugin(db, boot, project, { attemptId: attempt.id, role });
  }
  return attempt;
}

function judged(unit: UnitId, verdict: "approve" | "changes", opts: { legacy?: boolean } = {}): Attempt {
  const attempt = ran(unit, "judge", opts);
  putRecord(db, attempt.id, "judge", "", {
    verdict,
    runs: verdict === "approve" ? [1] : [],
    findings: verdict === "changes" ? ["a.ts:1 wrong"] : [],
    stalePages: [],
    question: null,
    afterCi: false,
  });
  return attempt;
}

const landed = (unit: UnitId, state: "passed" | "reverted" | "failed") =>
  db.prepare("INSERT INTO retro_watches (unit_id, sha, until, state, created_at) VALUES (?, 's', 'u', ?, 'c')").run(unit, state);

const disagree = (unit: UnitId, on: Attempt) =>
  recordDisagreement(db, { unitId: unit, ref: `a${on.id}:chose:0`, about: "x", reason: "y", action: "note" }, () => true);

const numbers = (v: PromptVersion) => ({
  text: v.text,
  units: v.units,
  sentBack: v.sentBack,
  rounds: v.rounds,
  disagreements: v.disagreements,
  reverted: v.reverted,
});
const row = (text: string | null, units = 0, sentBack = 0, rounds = 0, disagreements = 0, reverted = 0) => ({
  text,
  units,
  sentBack,
  rounds,
  disagreements,
  reverted,
});

describe("prompt history", () => {
  it("counts units, send-backs, rounds, disagreements and reverts under each note version, earlier runs as unknown", () => {
    const old = work();
    ran(old, "worker", { legacy: true });
    judged(old, "changes", { legacy: true });

    setPromptText(db, boot, "project", project, "worker", "notes", "Use tabs.");
    const first = work();
    ran(first, "worker");
    judged(first, "changes");
    ran(first, "worker");
    judged(first, "changes");

    setPromptText(db, boot, "project", project, "worker", "notes", "Use spaces.");
    ran(first, "worker");
    judged(first, "approve");

    const second = work();
    const w = ran(second, "worker");
    judged(second, "changes");
    ran(second, "worker");
    const approval = judged(second, "approve");
    disagree(second, w);
    disagree(second, approval);
    landed(second, "reverted");

    const third = work();
    ran(third, "worker");
    judged(third, "approve");
    landed(third, "failed");

    const fourth = work();
    ran(fourth, "worker");
    judged(fourth, "approve");
    landed(fourth, "passed");

    const worker = promptHistory(db, boot, project, "worker");
    expect(worker.notes.map(numbers)).toEqual([row(null, 1, 1, 1), row(""), row("Use tabs.\n", 1, 1, 2), row("Use spaces.\n", 4, 1, 1, 1, 2)]);
    expect(worker.notes.map((v) => v.current)).toEqual([false, false, false, true]);
    expect(Object.keys(worker.notes[0]!).sort()).toEqual(["current", "disagreements", "reverted", "rounds", "sentBack", "sha", "text", "units"]);

    const judge = promptHistory(db, boot, project, "judge");
    expect(judge.notes.map(numbers)).toEqual([row(null, 1, 1, 1), row("", 4, 2, 3, 1, 2)]);
  });

  it("lists guidance versions in order from yagura's default, keeping replaced text, including a global edit", () => {
    const unit = work();
    ran(unit, "worker");
    setPromptText(db, boot, "project", project, "worker", "guidance", "Mine one.");
    setPromptText(db, boot, "project", project, "worker", "guidance", "Mine two.");
    const second = work();
    ran(second, "worker");
    judged(second, "changes");
    setPromptText(db, boot, "project", project, "worker", "guidance", null);
    setPromptText(db, boot, "global", "", "worker", "guidance", "Everyone's.");

    const { guidance } = promptHistory(db, boot, project, "worker");
    expect(guidance.map(numbers)).toEqual([row(defaultGuidance(boot, "worker"), 1), row("Mine one.\n"), row("Mine two.\n", 1, 1, 1), row("Everyone's.\n")]);
    expect(guidance.map((v) => v.current)).toEqual([false, false, false, true]);
  });

  // yagura upgraded with a changed default for the worker.
  const upgraded = (): Bootstrap => {
    const skillsDir = mkdtempSync(join(tmpdir(), "yagura-skills-"));
    cpSync(BUNDLED_SKILLS_DIR, skillsDir, { recursive: true });
    appendFileSync(join(skillsDir, "skills", "yagura-worker", "SKILL.md"), "\nA newer rule.\n");
    return { ...boot, skillsDir };
  };
  const listed = (at: Bootstrap) => promptHistory(db, at, project, "worker").guidance.map((v) => [v.text, v.units, v.current]);

  it("lists a default that changed after a run under the old one last, as current", () => {
    ran(work(), "worker");
    const next = upgraded();
    expect(listed(next)).toEqual([
      [defaultGuidance(boot, "worker"), 1, false],
      [defaultGuidance(next, "worker"), 0, true],
    ]);
  });

  for (const scope of ["project", "global"] as const)
    it(`does not put a newer default before older versions while a ${scope} override is in force`, () => {
      ran(work(), "worker");
      setPromptText(db, boot, scope, scope === "project" ? project : "", "worker", "guidance", "Mine.");
      const next = upgraded();
      expect(listed(next)).toEqual([
        [defaultGuidance(boot, "worker"), 1, false],
        ["Mine.\n", 0, true],
      ]);

      setPromptText(db, boot, scope, scope === "project" ? project : "", "worker", "guidance", null);
      ran(work(), "worker");
      expect(promptHistory(db, next, project, "worker").guidance.map((v) => v.text)).toEqual([
        defaultGuidance(boot, "worker"),
        "Mine.\n",
        defaultGuidance(next, "worker"),
      ]);
    });

  it("keeps the default that an override replaced before any run, first, across an upgrade", () => {
    setPromptText(db, boot, "project", project, "worker", "guidance", "Mine.");
    expect(listed(upgraded())).toEqual([
      [defaultGuidance(boot, "worker"), 0, false],
      ["Mine.\n", 0, true],
    ]);
  });

  it("gives the planner the units its runs planned, and the unit lead only what was judged after it spoke", () => {
    const planning = addUnit(db, {
      projectId: project,
      type: "plan",
      repoId: null,
      goal: "plan",
      acceptance: ["x"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    }).id;
    setPromptText(db, boot, "project", project, "all", "notes", "Plan small.");
    const planner = ran(planning, "planner");
    const drain = db.prepare("INSERT INTO drains (project_id, planner_attempt_id, started_at) VALUES (?, ?, 'now')").run(project, planner.id);
    const planned = work();
    const other = work();
    db.prepare("UPDATE units SET created_by_drain_id = ? WHERE id IN (?, ?)").run(drain.lastInsertRowid, planned, planning);

    ran(planned, "worker");
    judged(planned, "changes");
    const lead = ran(planned, "lead");
    ran(planned, "worker");
    judged(planned, "changes");
    ran(other, "worker");
    judged(other, "changes");
    disagree(planned, lead);
    landed(planned, "reverted");

    expect(promptHistory(db, boot, project, "planner").notes.map(numbers)).toEqual([row(""), row("Plan small.\n", 1, 1, 2, 1, 1)]);
    expect(promptHistory(db, boot, project, "lead").notes.map(numbers)).toEqual([row(""), row("Plan small.\n", 1, 1, 1, 1, 1)]);
  });
});
