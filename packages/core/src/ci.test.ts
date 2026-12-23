import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attemptRecorder, type RunContext } from "./agent.js";
import { ciSection, readCi, recordCi } from "./ci.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { Attempt, ProjectId, RepoId, Sha, Unit } from "./domain.js";
import { readChecks, readGitlabStatus, saveMergeRequest } from "./forge.js";
import { commitAll, git } from "./git.js";
import { checkReady } from "./merge.js";
import { layout } from "./paths.js";
import { recordCli } from "./record-cli.js";
import { getRecord, putRecord } from "./records.js";
import { roundText, type WorkerRound } from "./resume.js";
import {
  addProject,
  addRepo,
  addUnit,
  createAttempt,
  getUnit,
  lastTransition,
  openStore,
  setApprovedSha,
  setMergePolicy,
  setProjectState,
  setRepoForge,
  setUnitBranch,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";

const project = "p" as ProjectId;
const who = { name: "t", email: "t@t" };
const RUNNING = { name: "tests", status: "IN_PROGRESS", conclusion: "", detailsUrl: "https://ci.example/1" };
const PASSED = { ...RUNNING, status: "COMPLETED", conclusion: "SUCCESS" };
const FAILED = { ...RUNNING, status: "COMPLETED", conclusion: "FAILURE" };
const CANCELLED = { ...RUNNING, status: "COMPLETED", conclusion: "CANCELLED" };

let boot: Bootstrap;
let db: Db;
let ctx: RunContext;
let ghState: string;
let unit: Unit;
let judge: Attempt;
let head: Sha;

const setCi = (checks: object[], runs: object[] = []) => {
  const s = existsSync(ghState) ? JSON.parse(readFileSync(ghState, "utf8")) : { calls: [] };
  const pr = { number: 1, url: "u", head: unit.branch, base: "main", title: "t", body: "", state: "OPEN", isDraft: false, ...s.prs?.[0], checks };
  writeFileSync(ghState, JSON.stringify({ ...s, prs: [pr], runs }));
};
const state = () => getUnit(db, unit.id).state;
const age = () => db.prepare("UPDATE events SET ts = '2020-01-01T00:00:00.000Z' WHERE unit_id = ?").run(unit.id);
const approve = (afterCi: boolean) => {
  putRecord(db, judge.id, "judge", "", { verdict: "approve", runs: [1], findings: [], stalePages: [], question: null, afterCi });
  setApprovedSha(db, unit.id, head);
  transitionUnit(db, unit.id, "ready", { head });
};

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "yagura-ci-"));
  const seed = join(root, "seed");
  mkdirSync(seed);
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", who);
  const origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  await git(["checkout", "--quiet", "-b", "yagura/p/u1"], { cwd: seed });
  writeFileSync(join(seed, "added.txt"), "work\n");
  await commitAll(seed, "work", who);
  await git(["push", "--quiet", origin, "yagura/p/u1"], { cwd: seed });
  head = (await git(["rev-parse", "HEAD"], { cwd: seed })) as Sha;

  boot = { home: join(root, "home"), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: {}, cli: [] };
  addRepo(db, { id: "r", url: origin, defaultBranch: "main" });
  setRepoForge(db, "r" as RepoId, "gh", true);
  setSetting(db, "repo", "r", "forge.repo", "ultish/r");
  setSetting(db, "global", "", "forge.gh_bin", fileURLToPath(new URL("./harness/fixtures/fake-gh.mjs", import.meta.url)));
  ghState = join(root, "gh.json");
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = ghState;
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
  setProjectState(db, project, "active");
  setMergePolicy(db, project, "auto");
  unit = addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["CI passes"], timeboxSeconds: 60, maxAttempts: 2 });
  setUnitBranch(db, unit.id, "yagura/p/u1");
  for (const to of ["building", "judging"] as const) transitionUnit(db, unit.id, to);
  unit = getUnit(db, unit.id);
  saveMergeRequest(db, {
    unitId: unit.id,
    forge: "github",
    forgeRepo: "ultish/r",
    number: 1,
    url: "u",
    branch: unit.branch!,
    headSha: head,
    baseSha: head,
  });
  judge = createAttempt(db, unit.id, "claude", null);
  db.prepare("UPDATE attempts SET role = 'judge' WHERE id = ?").run(judge.id);
  updateAttempt(db, judge.id, { state: "running", headSha: head });
});

afterEach(() => {
  delete process.env.FAKE_GH_ORIGIN;
  delete process.env.FAKE_GH_STATE;
});

describe("what a judge is told about CI", () => {
  it("lists each check of the head with its result and link", async () => {
    setCi([PASSED, { ...FAILED, name: "lint" }]);
    const ci = await readCi(db, unit, head);
    expect(ci.state).toBe("failed");
    expect(ciSection(ci, head)).toContain("- tests: passed (https://ci.example/1)\n- lint: failed (https://ci.example/1)");
  });

  it("says plainly when there is no CI, for a repo with none and for one with no pull requests", async () => {
    setCi([]);
    expect(await readCi(db, unit, head)).toEqual({ state: "none", checks: [] });
    setRepoForge(db, "r" as RepoId, "none", true);
    const ci = await readCi(db, unit, head);
    expect(ci.state).toBe("no-forge");
    expect(ciSection(ci, head)).toMatch(/no CI result to wait for/);
  });

  it("does not pass off another commit's result, or a forge that cannot be read, as this head's", async () => {
    setCi([PASSED]);
    expect((await readCi(db, unit, "f".repeat(40) as Sha)).state).toBe("none");
    setSetting(db, "global", "", "forge.gh_bin", "/nonexistent/gh");
    expect((await readCi(db, unit, head)).state).toBe("unreadable");
  });

  it("counts a cancelled check and a skipped pipeline as neither pass nor fail", () => {
    expect(readChecks([CANCELLED])).toMatchObject({ checks: [{ state: "incomplete" }], failing: [], pending: [] });
    expect(readGitlabStatus({ state: "opened", sha: "a", head_pipeline: { status: "skipped" } })).toMatchObject({
      checks: [{ state: "incomplete" }],
      failing: [],
      pending: [],
    });
    expect(readGitlabStatus({ state: "opened", sha: "a", head_pipeline: { status: "running" } })).toMatchObject({ pending: ["pipeline"] });
  });
});

describe("yagura judge approve --after-ci", () => {
  const record = async () => {
    const env = { ...process.env, YAGURA_HOME: boot.home, ...attemptRecorder(db, { attempt: judge, unit, projectId: project, role: "judge" }).env };
    const run = db
      .prepare(
        "INSERT INTO evidence_runs (attempt_id, at, sha, label, command, exit_code, duration_ms, created_at) VALUES (?, 'head', ?, 'l', 'true', 0, 1, 't')",
      )
      .run(judge.id, head);
    return recordCli(["judge", "approve", "--runs", String(run.lastInsertRowid), "--after-ci"], env, () => "");
  };

  it("is recorded while CI runs", async () => {
    setCi([RUNNING]);
    expect(await record()).toMatchObject({ code: 0 });
    expect(getRecord(db, judge.id, "judge")).toMatchObject({ verdict: "approve", afterCi: true });
  });

  it("is refused when there is no CI to wait for, or it already failed", async () => {
    setCi([]);
    expect(await record()).toMatchObject({ code: 1, output: expect.stringMatching(/there is none/) });
    setCi([FAILED]);
    expect(await record()).toMatchObject({ code: 1, output: expect.stringMatching(/already failed.*tests: failed/) });
    expect(getRecord(db, judge.id, "judge")).toBeNull();
  });

  it("goes by what yagura read at the start when the session cannot reach the forge", async () => {
    setCi([RUNNING]);
    const atStart = await readCi(db, unit, head);
    setSetting(db, "global", "", "forge.gh_bin", "/nonexistent/gh");
    expect(await record()).toMatchObject({ code: 1, output: expect.stringMatching(/could not read CI/) });
    recordCi(db, unit, judge.id, head, atStart);
    expect(await record()).toMatchObject({ code: 0 });
  });
});

describe("a unit approved on condition that CI passes", () => {
  it("waits while CI runs, then merges with no other judge", async () => {
    setCi([RUNNING]);
    approve(true);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("ready");
    setCi([PASSED]);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("merged");
  });

  it("does not merge while CI has not reported, and goes back to a judge when none ever does", async () => {
    setCi([]);
    approve(true);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("ready");
    age();
    await checkReady(ctx, unit.id);
    expect(state()).toBe("judging");
    expect(lastTransition(db, unit.id)?.data.reason).toMatch(/no CI ran/);
  });

  it("does not take a cancelled run for a pass", async () => {
    setCi([CANCELLED]);
    approve(true);
    age();
    await checkReady(ctx, unit.id);
    expect(state()).toBe("judging");
  });

  it("runs failed CI once more, then sends the log to the worker, not the unit lead", async () => {
    setCi([FAILED], [{ databaseId: 7, name: "tests", head, conclusion: "failure", log: "expected grey, got white" }]);
    approve(true);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("ready");
    await checkReady(ctx, unit.id);
    expect(state()).toBe("building");
    const text = roundText(lastTransition(db, unit.id)?.data.round as WorkerRound);
    expect(text).toContain("CI failed twice");
    expect(text).toContain("### tests\n    expected grey, got white");
  });

  it("goes to the unit lead once CI has sent it back as often as a judge may", async () => {
    setSetting(db, "global", "", "judge.max_rounds", 1);
    setCi([FAILED]);
    approve(true);
    await checkReady(ctx, unit.id);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("building");
    transitionUnit(db, unit.id, "judging");
    transitionUnit(db, unit.id, "ready", { head });
    await checkReady(ctx, unit.id);
    expect(state()).toBe("stuck");
  });
});

describe("a unit approved outright", () => {
  it("still merges at once in a repo with no CI", async () => {
    setCi([]);
    approve(false);
    await checkReady(ctx, unit.id);
    expect(state()).toBe("merged");
  });
});
