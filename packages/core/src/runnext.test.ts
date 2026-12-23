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
import { holdUnit } from "./hold.js";
import { markRunNext, unmarkRunNext } from "./runnext.js";
import { readiness, runOrder, slotQueue } from "./schedule.js";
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
  root = mkdtempSync(join(tmpdir(), "yagura-runnext-"));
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

const unit = (after: UnitId[] = []): UnitId =>
  addUnit(db, {
    after,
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

const started = (...ids: UnitId[]) => ids.filter((id) => attempts(id).length > 0);
const merge = (id: UnitId) => db.prepare("UPDATE units SET state = 'merged' WHERE id = ?").run(id);
const oneSlot = () => setSetting(db, "project", project, "project.max_in_flight", 1);

describe("running a unit next", () => {
  it("gives the one free slot to the marked later unit before the earlier ones", async () => {
    oneSlot();
    const [a, b, c] = [unit(), unit(), unit()] as const;
    markRunNext(db, c);
    await tickToIdle();
    expect(started(a, b, c)).toEqual([c]);
  }, 30_000);

  it("starts the most recently marked unit first, and the creation-order one again once unmarked", async () => {
    oneSlot();
    const [a, b, c] = [unit(), unit(), unit()] as const;
    markRunNext(db, b);
    markRunNext(db, c);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([c, b, a]);
    unmarkRunNext(db, c);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([b, a, c]);
    unmarkRunNext(db, b);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([a, b, c]);
    expect(getUnit(db, b).runNext).toBeNull();
  });

  it("brings the unfinished units a marked unit comes after ahead with it, and still waits for them", async () => {
    oneSlot();
    const a = unit();
    const b = unit();
    const c = unit();
    const d = unit([c]);
    const e = unit([d]);
    markRunNext(db, e);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([c, a, b]);
    await tickToIdle();
    expect(started(a, b, c, d, e)).toEqual([c]);
    merge(c);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([d, a, b]);
  }, 30_000);

  it("numbers the units that wait only for a slot in the order the scheduler starts them, and leaves the rest out", async () => {
    oneSlot();
    const [a, b, c, d] = [unit(), unit(), unit(), unit()] as const;
    const blocked = unit([a]);
    const onHold = unit();
    holdUnit(db, onHold);
    markRunNext(db, c);
    const building = unit();
    transitionUnit(db, building, "building", { round: { kind: "first" } });
    const judging = unit();
    transitionUnit(db, judging, "building", { round: { kind: "first" } });
    transitionUnit(db, judging, "judging", {});
    const queue = () => slotQueue(db, project);
    expect(queue()).toEqual([c, a, b, d, building, judging]);
    expect(queue()).not.toContain(blocked);
    expect(queue()).not.toContain(onHold);
    const first = queue()[0]!;
    await tickToIdle();
    expect(started(a, b, c, d)).toEqual([first]);
  }, 30_000);

  it("has no queue while the project is stopped, paused or closed", () => {
    const a = unit();
    expect(slotQueue(db, project)).toEqual([a]);
    db.prepare("UPDATE projects SET andon_reason = 'x' WHERE id = ?").run(project);
    expect(slotQueue(db, project)).toEqual([]);
    db.prepare("UPDATE projects SET andon_reason = NULL, state = 'paused' WHERE id = ?").run(project);
    expect(slotQueue(db, project)).toEqual([]);
  });

  it("foresees the order: the queue, then each unit once those it comes after have merged, a marked one ahead of its peers", () => {
    const running = unit();
    transitionUnit(db, running, "building", { round: { kind: "first" } });
    createAttempt(db, running, "claude", null);
    db.prepare("UPDATE attempts SET state = 'running' WHERE unit_id = ?").run(running);
    const b = unit([running]);
    const c = unit([b]);
    const free = unit();
    const marked = unit([running]);
    markRunNext(db, marked);
    expect(slotQueue(db, project)).toEqual([free]);
    expect(runOrder(db, project)).toEqual([free, marked, b, c]);
    db.prepare("UPDATE projects SET state = 'paused' WHERE id = ?").run(project);
    expect(runOrder(db, project)).toEqual([]);
  });

  it("gives no place to a unit held up by the developer, or to one behind it", () => {
    const paused = unit();
    unit([unit([paused])]);
    holdUnit(db, paused);
    const asks = unit();
    unit([asks]);
    addGate(db, { projectId: project, unitId: asks, kind: "lead", question: "?", options: ["yes"] });
    const free = unit();
    const behindFree = unit([free]);
    expect(runOrder(db, project)).toEqual([free, behindFree]);
  });

  it("does not push forward a unit that is already merged", () => {
    const a = unit();
    const b = unit([a]);
    const c = unit();
    merge(a);
    markRunNext(db, b);
    expect(readiness(db, project).ready.map((u) => u.id)).toEqual([b, c]);
    expect(() => markRunNext(db, a)).toThrow();
  });

  it("serves a building unit waiting for an agent ahead of an earlier one, without stopping anything running", async () => {
    oneSlot();
    const a = unit();
    const b = unit();
    transitionUnit(db, a, "building", { round: { kind: "first" } });
    transitionUnit(db, b, "building", { round: { kind: "first" } });
    markRunNext(db, b);
    await tickToIdle();
    expect(started(a, b)).toEqual([b]);
  }, 30_000);

  it("skips a held marked unit without letting it block the units behind it", async () => {
    oneSlot();
    const a = unit();
    const b = unit();
    markRunNext(db, b);
    holdUnit(db, b);
    await tickToIdle();
    expect(getUnit(db, b).heldAt).not.toBeNull();
    expect(started(a, b)).toEqual([a]);
  }, 30_000);

  it("is still marked when the store is opened again", () => {
    const a = unit();
    unit();
    markRunNext(db, a);
    db.close();
    db = openStore(layout(ctx.boot).db);
    expect(getUnit(db, a).runNext).not.toBeNull();
  });

  it("refuses to mark a unit twice, to unmark one that is not marked, or to mark a finished one", () => {
    const a = unit();
    markRunNext(db, a);
    expect(() => markRunNext(db, a)).toThrow(/already/);
    unmarkRunNext(db, a);
    expect(() => unmarkRunNext(db, a)).toThrow(/not marked/);
    transitionUnit(db, a, "dropped", {});
    expect(() => markRunNext(db, a)).toThrow(/dropped/);
  });
});
