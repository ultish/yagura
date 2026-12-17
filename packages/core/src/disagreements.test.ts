import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { AttemptId, DisagreementAction, IsoTime, ProjectId, RepoId, UnitId } from "./domain.js";
import { DisagreementInvalid, disagreementChoices, listDisagreements, recordDisagreement } from "./disagreements.js";
import { holdUnit } from "./hold.js";
import { pendingWake } from "./lead.js";
import { listDeveloperNotes, notesForBrief } from "./notes.js";
import { layout } from "./paths.js";
import { listSteers } from "./steer.js";
import { generateStatus } from "./status.js";
import {
  addProject,
  addRepo,
  addUnit,
  createAttempt,
  getProject,
  getUnit,
  openStore,
  setProjectState,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";

const project = "p" as ProjectId;
let db: Db;
let boot: Bootstrap;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "yagura-disagree-"));
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
});

type Path = "building" | "judging" | "ready" | "stuck" | "merged" | "dropped";
const unit = (path: Path[] = [], type: "work" | "plan" = "work"): UnitId => {
  const id = addUnit(db, {
    projectId: project,
    type,
    repoId: type === "work" ? ("r" as RepoId) : null,
    goal: "g",
    acceptance: ["a"],
    timeboxSeconds: 60,
    maxAttempts: 3,
  }).id;
  for (const to of path) transitionUnit(db, id, to, to === "merged" ? { sha: null, unchanged: true } : {});
  return id;
};
const running = (id: UnitId, role: "worker" | "judge"): AttemptId => {
  const a = createAttempt(db, id, "claude", null);
  updateAttempt(db, a.id, { state: "running", role, startedAt: new Date(Date.now() - 5000).toISOString() as IsoTime });
  return a.id;
};
const disagree = (id: UnitId, action: DisagreementAction) =>
  recordDisagreement(db, { unitId: id, ref: "general", about: "rounding with `floor`", reason: "it must round half up", action }, () => true);

describe("disagreeing on a work unit that has not merged", () => {
  it("offers fixing it in the unit first, and merged, dropped and planning units keep the follow-up choice", () => {
    for (const path of [[], ["building"], ["building", "judging"], ["building", "judging", "ready"], ["building", "stuck"]] as Path[][])
      expect(disagreementChoices(getUnit(db, unit(path))).choices).toEqual(["fix", "note"]);
    for (const id of [unit(["building", "judging", "ready", "merged"]), unit(["dropped"]), unit([], "plan")])
      expect(disagreementChoices(getUnit(db, id))).toEqual({ choices: ["follow-up", "note"], fix: null });
  });

  it("refuses the choice the unit's state does not offer, and records nothing", () => {
    const open = unit(["building"]);
    const merged = unit(["building", "judging", "ready", "merged"]);
    expect(() => disagree(open, "follow-up")).toThrow(DisagreementInvalid);
    expect(() => disagree(merged, "fix")).toThrow(DisagreementInvalid);
    expect(() => disagree(unit(["dropped"]), "fix")).toThrow(DisagreementInvalid);
    expect(listDisagreements(db, {})).toEqual([]);
    expect(disagree(merged, "follow-up")).toMatchObject({ state: "open", delivery: null });
  });

  it("wakes a ready or stuck unit's lead with what was disagreed with and why", () => {
    for (const path of [
      ["building", "judging", "ready"],
      ["building", "stuck"],
    ] as Path[][]) {
      const id = unit(path);
      expect(disagree(id, "fix")).toMatchObject({ action: "fix", state: "noted", delivery: "Given to the unit lead." });
      const wake = pendingWake(db, getUnit(db, id))!;
      expect(wake.trigger).toBe("developer");
      expect(wake.detail).toContain("rounding with `floor`");
      expect(wake.detail).toContain("it must round half up");
    }
  });

  it("sends it to the running worker or judge, and wakes the lead if the unit turns ready with nobody having read it in a brief", () => {
    for (const [path, role] of [
      [["building"], "worker"],
      [["building", "judging"], "judge"],
    ] as const) {
      const id = unit([...path]);
      const attempt = running(id, role);
      disagree(id, "fix");
      const [steer] = listSteers(db, attempt);
      expect(steer!.body).toContain("rounding with `floor`");
      expect(steer!.body).toContain("it must round half up");
      updateAttempt(db, attempt, { state: "handed_off" });
      if (role === "worker") transitionUnit(db, id, "judging");
      transitionUnit(db, id, "ready");
      expect(pendingWake(db, getUnit(db, id))?.detail).toContain("it must round half up");
    }
  });

  it("is carried by the next agent's brief when none is running", () => {
    const id = unit();
    disagree(id, "fix");
    const brief = notesForBrief(db, id, createAttempt(db, id, "claude", null).id);
    expect(brief).toEqual([expect.stringContaining("it must round half up")]);
  });

  it("is not asked of the planner as a follow-up, while a merged unit's follow-up is", () => {
    disagree(unit(["building", "judging", "ready"]), "fix");
    const section = () => generateStatus(db, boot, project, 0).split("## The developer disagrees")[1]!.split("## Since the last plan")[0]!;
    expect(section()).toContain("(none)");
    disagree(unit(["building", "judging", "ready", "merged"]), "follow-up");
    expect(section()).toContain("it must round half up");
  });

  it("reopens a closed project, so there is an engine to act on it", () => {
    const id = unit(["building", "stuck"]);
    setProjectState(db, project, "closed");
    disagree(id, "note");
    expect(getProject(db, project).state).toBe("closed");
    disagree(id, "fix");
    expect(getProject(db, project).state).toBe("active");
  });

  it("says what will happen, by what the unit is doing", () => {
    const fix = (path: Path[]) => disagreementChoices(getUnit(db, unit(path))).fix;
    expect(fix(["building", "judging", "ready"])).toBe("The unit lead is woken to act on it.");
    expect(fix(["building", "stuck"])).toBe("The unit lead is woken to act on it.");
    expect(fix(["building"])).toBe("The running worker or judge gets it as a message. If it cannot, the next agent's brief carries it.");
    expect(fix([])).toBe("The next agent's brief carries it.");
    const held = unit(["building", "judging", "ready"]);
    holdUnit(db, held, "wait");
    expect(disagreementChoices(getUnit(db, held)).fix).toBe("The unit is paused: nothing acts on it until you resume it.");
    expect(disagree(held, "fix").delivery).toBe("The unit is paused: nothing acts on it until you resume it.");
    expect(listDeveloperNotes(db, held)).toHaveLength(1);
  });
});
