import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { dropUnit } from "./drop.js";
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
  root = mkdtempSync(join(tmpdir(), "yagura-drop-"));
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

async function builtUnit(): Promise<UnitId> {
  const id = unit();
  transitionUnit(db, id, "building", { round: { kind: "first" } });
  await runWorkerRound(ctx, id);
  expect(getUnit(db, id).state).toBe("judging");
  return id;
}

describe("dropping a unit", () => {
  it("ends a running worker, records the attempt as stopped and starts no other", async () => {
    const id = unit();
    transitionUnit(db, id, "building", { round: { kind: "first" } });
    process.env.FAKE_MODE = "hang";
    const round = runWorkerRound(ctx, id);
    await until(() => running(id));
    await dropUnit(db, id, "not needed any more");
    await round;
    process.env.FAKE_MODE = "engine";
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(attempts(id)).toEqual(["worker:stopped"]);
    expect(lastTransition(db, id)?.data).toMatchObject({ to: "dropped", by: "developer", reason: "The developer dropped it: not needed any more" });
    expect(unitStory(db, ctx.boot, getUnit(db, id)).entries.map((e) => e.body)).toContain("The developer dropped it: not needed any more");
  }, 30_000);

  it("ends a running judge and starts no other", async () => {
    const id = await builtUnit();
    process.env.FAKE_MODE = "hang";
    const round = runJudgeRound(ctx, id);
    await until(() => running(id));
    await dropUnit(db, id);
    await round;
    process.env.FAKE_MODE = "engine";
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(attempts(id)).toEqual(["worker:handed_off", "judge:stopped"]);
    expect(lastTransition(db, id)?.data.reason).toBe("The developer dropped it.");
  }, 30_000);

  it("ends a running unit lead, whose question is never asked", async () => {
    const id = unit();
    transitionUnit(db, id, "building");
    transitionUnit(db, id, "stuck", { reason: "the worker said it is stuck", trigger: "worker-stuck" });
    process.env.FAKE_MODE = "hang";
    const round = runLeadRound(ctx, id, { trigger: "worker-stuck", detail: "stuck" });
    await until(() => running(id));
    addGate(db, { projectId: project, unitId: id, kind: "lead", question: "what now?", options: [] });
    await dropUnit(db, id);
    await round;
    process.env.FAKE_MODE = "engine";
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(attempts(id)).toEqual(["lead:stopped"]);
    expect(listGates(db, project, "open").filter((g) => g.unitId === id)).toEqual([]);
  }, 30_000);

  it("starts no agent when the drop comes while the worker's checkout is being made", async () => {
    const id = unit();
    transitionUnit(db, id, "building", { round: { kind: "first" } });
    const round = runWorkerRound(ctx, id);
    await dropUnit(db, id);
    await round;

    expect(getUnit(db, id).state).toBe("dropped");
    expect(listAttempts(db, id).filter((a) => a.pid)).toEqual([]);
  }, 30_000);

  it("stays dropped across a restart that finds its attempt still marked running", async () => {
    const id = unit();
    transitionUnit(db, id, "building");
    const attempt = createAttempt(db, id, "claude", null);
    updateAttempt(db, attempt.id, { state: "running" });
    await dropUnit(db, id);
    new Engine(ctx, { projectId: project }).recoverOrphans();
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(listAttempts(db, id).map((a) => a.state)).toEqual(["stopped"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'engine.error'").get()).toEqual({ n: 0 });
  }, 30_000);

  it("closes the unit's open pull request with a comment saying why", async () => {
    onFakeGithub();
    const id = await builtUnit();
    await dropUnit(db, id, "superseded");

    expect(ghPrs()).toMatchObject([{ state: "CLOSED" }]);
    expect(ghPrs()[0]!.comment).toContain("The developer dropped it: superseded");
  }, 30_000);

  it("closes the pull request later when the forge could not be reached at the drop", async () => {
    onFakeGithub();
    const id = await builtUnit();
    setSetting(db, "global", "", "forge.gh_bin", "/nonexistent/gh");
    await dropUnit(db, id);
    expect(getUnit(db, id).state).toBe("dropped");
    expect(ghPrs()).toMatchObject([{ state: "OPEN" }]);
    setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
    await tickToIdle();

    expect(ghPrs()).toMatchObject([{ state: "CLOSED" }]);
  }, 30_000);

  it("closes the pull request of a unit the planner cancels, with the planner's reason", async () => {
    onFakeGithub();
    const id = await builtUnit();
    const delta = PlanDelta.parse({ cancel: [{ unit: `U${getUnit(db, id).seq}`, reason: "the project no longer needs it" }] });
    applyDelta(db, project, delta, null);
    await tickToIdle();

    expect(getUnit(db, id).state).toBe("dropped");
    expect(ghPrs()).toMatchObject([{ state: "CLOSED" }]);
    expect(ghPrs()[0]!.comment).toContain("the project no longer needs it");
  }, 30_000);

  it("closes a planner-cancelled unit's pull request once the forge is back", async () => {
    onFakeGithub();
    const id = await builtUnit();
    setSetting(db, "global", "", "forge.gh_bin", "/nonexistent/gh");
    applyDelta(db, project, PlanDelta.parse({ cancel: [{ unit: `U${getUnit(db, id).seq}`, reason: "not needed" }] }), null);
    await tickToIdle();
    expect(getUnit(db, id).state).toBe("dropped");
    expect(ghPrs()).toMatchObject([{ state: "OPEN" }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'pr.close_failed'").get()).toEqual({ n: 1 });
    setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
    await tickToIdle();

    expect(ghPrs()).toMatchObject([{ state: "CLOSED" }]);
  }, 30_000);

  it("closes the pull request of a unit its lead drops, once", async () => {
    onFakeGithub();
    const id = await builtUnit();
    transitionUnit(db, id, "stuck", { reason: "the worker said it is stuck", trigger: "worker-stuck" });
    process.env.FAKE_LEAD = "drop";
    await runLeadRound(ctx, id, { trigger: "worker-stuck", detail: "stuck" });
    await tickToIdle();
    delete process.env.FAKE_LEAD;

    expect(getUnit(db, id).state).toBe("dropped");
    expect(ghPrs()).toMatchObject([{ state: "CLOSED" }]);
    expect(ghPrs()[0]!.comment).toMatch(/Dropped|drop/i);
  }, 30_000);

  it("gives the judge the developer's notes verbatim and lets the unit it approves land", async () => {
    const id = await builtUnit();
    const note = "It is `pnpm run codegen`,\n\nnot generate.";
    addDeveloperNote(db, getUnit(db, id), note, () => true);
    await runJudgeRound(ctx, id);
    const judge = listAttempts(db, id)
      .filter((a) => a.role === "judge")
      .at(-1)!;
    const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, judge.n), "utf8");
    expect(brief).toContain("## THE DEVELOPER'S NOTES\n");
    expect(brief).toContain("override the goal, acceptance and context where they conflict");
    expect(brief).toContain(`\n---\n${note}\n---\n`);
    expect(getUnit(db, id).state).toBe("ready");
    expect(unreadNotes(db, getUnit(db, id))).toEqual([]);
  }, 30_000);

  it("does not merge a ready unit dropped while yagura was checking it", async () => {
    const id = await builtUnit();
    await runJudgeRound(ctx, id);
    expect(getUnit(db, id).state).toBe("ready");
    const before = await git(["rev-parse", "main"], { gitDir: origin });
    const check = checkReady(ctx, id);
    await dropUnit(db, id);
    await check;

    expect(getUnit(db, id).state).toBe("dropped");
    expect(await git(["rev-parse", "main"], { gitDir: origin })).toBe(before);
  }, 30_000);

  it("refuses while the merge is being made, and the unit ends up merged", async () => {
    const merging = join(root, "merging");
    const slow = join(root, "slow-gh");
    writeFileSync(slow, `#!/bin/sh\n[ "$2" = merge ] && touch '${merging}' && sleep 1\nexec '${fixtures("fake-gh.mjs")}' "$@"\n`);
    chmodSync(slow, 0o755);
    onFakeGithub(slow);
    const id = await builtUnit();
    await runJudgeRound(ctx, id);
    const check = checkReady(ctx, id);
    await until(() => existsSync(merging));
    await expect(dropUnit(db, id)).rejects.toThrow(/is being merged/);
    await check;

    expect(getUnit(db, id).state).toBe("merged");
  }, 30_000);

  it("refuses a merged unit, a dropped unit and a planning round", async () => {
    const merged = unit();
    transitionUnit(db, merged, "building");
    transitionUnit(db, merged, "merged");
    await expect(dropUnit(db, merged)).rejects.toThrow(/is merged and cannot be dropped/);
    const gone = unit();
    await dropUnit(db, gone);
    await expect(dropUnit(db, gone)).rejects.toThrow(/is dropped and cannot be dropped/);
    const plan = addUnit(db, { projectId: project, type: "plan", repoId: null, goal: "plan", acceptance: ["a delta"], timeboxSeconds: 60, maxAttempts: 1 });
    await expect(dropUnit(db, plan.id)).rejects.toThrow(/planning round/);
    expect(getUnit(db, plan.id).state).toBe("waiting");
  });
});
