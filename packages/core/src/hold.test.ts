import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import { spendsAttempt, type ProjectId, type RepoId, type UnitId } from "./domain.js";
import { dropUnit } from "./drop.js";
import { holdUnit, releaseUnit } from "./hold.js";
import { Engine } from "./engine.js";
import { applyDelta, PlanDelta } from "./plan.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { runJudgeRound } from "./judge.js";
import { addDeveloperNote, unreadNotes } from "./notes.js";
import { runLeadRound } from "./lead.js";
import { checkReady } from "./merge.js";
import { layout } from "./paths.js";
import { runWorkerRound } from "./runner.js";
import {
  addGate,
  addProject,
  addRepo,
  addUnit,
  createAttempt,
  getUnit,
  lastTransition,
  listAttempts,
  listGates,
  openStore,
  setMergePolicy,
  setRepoForge,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";
import { unitStory } from "./story.js";

const fixtures = (f: string) => fileURLToPath(new URL(`./harness/fixtures/${f}`, import.meta.url));
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fixtures("fake-agent.mjs"), ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;

let db: Db;
let ctx: RunContext;
let root: string;
let origin: string;
let ghState: string;
const project = "p" as ProjectId;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-hold-"));
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", { name: "t", email: "t@t" });
  origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "testbed", url: origin, defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "p", repos: ["testbed" as RepoId] });
  setMergePolicy(db, project, "auto");
  ghState = join(root, "gh.json");
  process.env.FAKE_MODE = "engine";
  process.env.FAKE_ORIGIN = origin;
});

afterEach(() => {
  for (const k of ["FAKE_MODE", "FAKE_ORIGIN", "FAKE_GH_ORIGIN", "FAKE_GH_STATE"]) delete process.env[k];
});

function onFakeGithub(bin = fixtures("fake-gh.mjs")) {
  setRepoForge(db, "testbed" as RepoId, "gh", true);
  setSetting(db, "repo", "testbed", "forge.repo", "ultish/testbed");
  setSetting(db, "global", "", "forge.gh_bin", bin);
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = ghState;
}
const ghPrs = () => (JSON.parse(readFileSync(ghState, "utf8")) as { prs: { state: string; comment?: string }[] }).prs;

const unit = (): UnitId =>
  addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "testbed" as RepoId,
    goal: "write a",
    acceptance: ["a file exists"],
    timeboxSeconds: 60,
    maxAttempts: 3,
  }).id;

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}
const running = (id: UnitId) => listAttempts(db, id).some((a) => a.state === "running" && a.pid);
const attempts = (id: UnitId) => listAttempts(db, id).map((a) => `${a.role}:${a.state}`);
const tickToIdle = async () => {
  const engine = new Engine(ctx, { projectId: project, tickMs: 20 });
  await engine.tick();
  await until(() => engine.busy === 0);
};

const runToIdle = () => new Engine(ctx, { projectId: project, tickMs: 20 }).runUntilIdle();

async function builtUnit(): Promise<UnitId> {
  const id = unit();
  transitionUnit(db, id, "building", { round: { kind: "first" } });
  await runWorkerRound(ctx, id);
  expect(getUnit(db, id).state).toBe("judging");
  return id;
}

describe("holding a unit", () => {
  it("ends a running worker as stopped, keeps the unit building, spends no try and starts no other", async () => {
    const id = unit();
    transitionUnit(db, id, "building", { round: { kind: "first" } });
    process.env.FAKE_MODE = "hang";
    const round = runWorkerRound(ctx, id);
    await until(() => running(id));
    holdUnit(db, id, "waiting for the schema deployment");
    await round;
    process.env.FAKE_MODE = "engine";
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("building");
    expect(getUnit(db, id).holdReason).toBe("waiting for the schema deployment");
    expect(attempts(id)).toEqual(["worker:stopped"]);
    expect(listAttempts(db, id).filter(spendsAttempt)).toEqual([]);
  }, 30_000);

  it("starts nothing for a waiting unit until it is released, then lets it run as it would have", async () => {
    const id = unit();
    holdUnit(db, id);
    await tickToIdle();
    expect(getUnit(db, id).state).toBe("waiting");
    expect(attempts(id)).toEqual([]);

    releaseUnit(db, id);
    expect(getUnit(db, id).heldAt).toBeNull();
    await runToIdle();
    expect(attempts(id).slice(0, 2)).toEqual(["worker:handed_off", "judge:handed_off"]);
  }, 30_000);

  it("resumes a unit whose worker the hold ended, with one try spent by the new worker", async () => {
    const id = unit();
    transitionUnit(db, id, "building", { round: { kind: "first" } });
    process.env.FAKE_MODE = "hang";
    const round = runWorkerRound(ctx, id);
    await until(() => running(id));
    holdUnit(db, id);
    await round;
    process.env.FAKE_MODE = "engine";
    releaseUnit(db, id);
    await tickToIdle();

    expect(attempts(id).slice(0, 2)).toEqual(["worker:stopped", "worker:handed_off"]);
    expect(listAttempts(db, id).filter((a) => a.role === "worker" && spendsAttempt(a))).toHaveLength(1);
  }, 30_000);

  it("stays held across a restart that finds its attempt still marked running, without failing it", async () => {
    const id = unit();
    transitionUnit(db, id, "building");
    const attempt = createAttempt(db, id, "claude", null);
    updateAttempt(db, attempt.id, { state: "running" });
    holdUnit(db, id);
    const restarted = new Engine(ctx, { projectId: project });
    restarted.recoverOrphans();
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("building");
    expect(getUnit(db, id).heldAt).not.toBeNull();
    expect(listAttempts(db, id).map((a) => a.state)).toEqual(["stopped"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'engine.error'").get()).toEqual({ n: 0 });
  }, 30_000);

  it("is still held when the store is opened again", async () => {
    const id = unit();
    holdUnit(db, id, "later");
    db.close();
    db = openStore(layout(ctx.boot).db);
    ctx = { ...ctx, db };
    await tickToIdle();

    expect(getUnit(db, id).holdReason).toBe("later");
    expect(attempts(id)).toEqual([]);
  }, 30_000);

  it("adds the hold reason and the release note as unit notes the next worker reads", async () => {
    const id = unit();
    holdUnit(db, id, "the schema is not deployed yet");
    releaseUnit(db, id, "the schema is deployed");
    expect(getUnit(db, id).notes).toEqual(["Paused by the developer: the schema is not deployed yet", "Resumed by the developer: the schema is deployed"]);
    await tickToIdle();
    const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, 1), "utf8");
    expect(brief).toContain("the schema is not deployed yet");
    expect(brief).toContain("the schema is deployed");
  }, 30_000);

  it("ends a running judge as stopped and runs the judge again after the release", async () => {
    const id = await builtUnit();
    process.env.FAKE_MODE = "hang";
    const round = runJudgeRound(ctx, id);
    await until(() => running(id));
    holdUnit(db, id);
    await round;
    process.env.FAKE_MODE = "engine";
    await tickToIdle();
    expect(getUnit(db, id).state).toBe("judging");
    expect(attempts(id)).toEqual(["worker:handed_off", "judge:stopped"]);

    releaseUnit(db, id);
    await runToIdle();
    expect(attempts(id)).toEqual(["worker:handed_off", "judge:stopped", "judge:handed_off"]);
  }, 30_000);

  it("refuses to hold a unit twice, to release one that is not held, or to hold one that is over", async () => {
    const id = unit();
    expect(() => releaseUnit(db, id)).toThrow(/not paused/);
    holdUnit(db, id);
    expect(() => holdUnit(db, id)).toThrow(/already paused/);
    await dropUnit(db, id);
    expect(() => holdUnit(db, id)).toThrow(/dropped/);
  }, 30_000);

  it("still lets a held unit with a running worker be dropped", async () => {
    const id = unit();
    transitionUnit(db, id, "building", { round: { kind: "first" } });
    process.env.FAKE_MODE = "hang";
    const round = runWorkerRound(ctx, id);
    await until(() => running(id));
    holdUnit(db, id);
    await round;
    await dropUnit(db, id, "not needed");
    process.env.FAKE_MODE = "engine";
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(attempts(id)).toEqual(["worker:stopped"]);
  }, 30_000);

  it("still lets a held waiting unit be dropped", async () => {
    const id = unit();
    holdUnit(db, id);
    await dropUnit(db, id);
    expect(getUnit(db, id).state).toBe("dropped");
  }, 30_000);
});
