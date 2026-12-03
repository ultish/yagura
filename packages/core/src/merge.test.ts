import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { ProjectId, RepoId, Unit } from "./domain.js";
import { commitAll, git } from "./git.js";
import { layout } from "./paths.js";
import { checkReady } from "./merge.js";
import { unitStory } from "./story.js";
import {
  addProject,
  addRepo,
  addUnit,
  answerGate,
  getUnit,
  listGates,
  openStore,
  setApprovedSha,
  setMergePolicy,
  setProjectState,
  setRepoForge,
  setUnitBranch,
  transitionUnit,
  type Db,
} from "./store.js";

const project = "p" as ProjectId;
let root: string;
let origin: string;
let seed: string;
let db: Db;
let ctx: RunContext;
let ghState: string;
const who = { name: "t", email: "t@t" };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-merge-"));
  seed = join(root, "seed");
  mkdirSync(seed);
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", who);
  origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  await git(["remote", "add", "origin", origin], { cwd: seed });
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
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
});

afterEach(() => {
  delete process.env.FAKE_GH_ORIGIN;
  delete process.env.FAKE_GH_STATE;
});

// A ready unit whose branch holds one worker commit: an empty one, or one that adds a file.
async function readyUnit(change: boolean): Promise<Unit> {
  const unit = addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
  const branch = `yagura/p/u${unit.seq}`;
  await git(["checkout", "--quiet", "-b", branch, "main"], { cwd: seed });
  if (change) writeFileSync(join(seed, "added.txt"), "work\n");
  await git(["add", "-A"], { cwd: seed });
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "work"], { cwd: seed });
  await git(["push", "--quiet", "origin", branch], { cwd: seed });
  await git(["checkout", "--quiet", "main"], { cwd: seed });
  setUnitBranch(db, unit.id, branch);
  for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, unit.id, to);
  setApprovedSha(db, unit.id, await git(["rev-parse", branch], { cwd: seed }));
  return getUnit(db, unit.id);
}

const mainSha = () => git(["rev-parse", "refs/heads/main"], { gitDir: origin });
const forgeCalls = () => (existsSync(ghState) ? (JSON.parse(readFileSync(ghState, "utf8")) as { calls: string[] }).calls : []);
const landGate = (unit: Unit) => listGates(db, project).filter((g) => g.unitId === unit.id && g.kind === "land")[0]!;

describe("a ready unit whose branch has no changes against its base", () => {
  it("asks to accept it, not merge it, and accepting finishes the unit with no commit on the base and no forge call", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(false);
    const before = await mainSha();

    expect(await checkReady(ctx, unit.id)).toBeNull();
    const gate = landGate(unit);
    expect(gate.question).toBe(
      `U${unit.seq} is approved at ${unit.approvedSha!.slice(0, 10)} but made no code changes against main, and has no pull/merge request. Accept it as done?`,
    );
    expect(gate.options).toEqual(["accept", "hold"]);
    expect(unitStory(db, ctx.boot, getUnit(db, unit.id)).now.headline).toBe("Approved with no code changes. Waits for you to accept it.");

    answerGate(db, gate.id, "accept");
    await checkReady(ctx, unit.id);
    const done = getUnit(db, unit.id);
    expect(done.state).toBe("merged");
    expect(done.mergedSha).toBeNull();
    expect(unitStory(db, ctx.boot, done).now.headline).toBe("Accepted with no code changes; nothing was merged into main.");
    expect(await mainSha()).toBe(before);
    expect(forgeCalls()).toEqual([]);
  });

  it("finishes under the auto-merge policy without an empty merge commit on the base", async () => {
    setMergePolicy(db, project, "auto");
    const unit = await readyUnit(false);
    const before = await mainSha();

    await checkReady(ctx, unit.id);
    expect(getUnit(db, unit.id).state).toBe("merged");
    expect(listGates(db, project)).toEqual([]);
    expect(await mainSha()).toBe(before);
    expect(forgeCalls()).toEqual([]);
  });
});

describe("a ready unit with changes", () => {
  it("still asks to merge it, and merging puts a merge commit of its head on the base", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    const before = await mainSha();

    await checkReady(ctx, unit.id);
    const gate = landGate(unit);
    expect(gate.question).toBe(`U${unit.seq} is approved and passes CI at ${unit.approvedSha!.slice(0, 10)}. Merge it into main?`);
    expect(gate.options).toEqual(["land", "hold"]);

    answerGate(db, gate.id, "land");
    await checkReady(ctx, unit.id);
    const done = getUnit(db, unit.id);
    expect(done.state).toBe("merged");
    expect(await mainSha()).toBe(done.mergedSha);
    expect((await git(["log", "-1", "--format=%P", done.mergedSha!], { gitDir: origin })).split(" ")).toEqual([before, unit.approvedSha]);
  });
});
