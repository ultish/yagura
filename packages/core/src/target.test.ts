import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { gitRead } from "./agentcli.js";
import { setSetting, type Bootstrap } from "./config.js";
import { exportDefinitions, importDefinitions } from "./definitions.js";
import type { EnvironmentId, ProjectId, RepoId, Unit } from "./domain.js";
import { Engine } from "./engine.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { runJudgeRound } from "./judge.js";
import { runLeadRound } from "./lead.js";
import { checkReady } from "./merge.js";
import { layout } from "./paths.js";
import { applyProposal, checkProposalTargets, ProposalBody, ProposalInvalid } from "./proposal.js";
import { changeTargets } from "./repos.js";
import { scanReverts } from "./retro.js";
import { runWorkerRound } from "./runner.js";
import {
  addEnvironment,
  addProject,
  addRepo,
  addUnit,
  getUnit,
  listUnits,
  openStore,
  projectRepos,
  setMergePolicy,
  setProjectEnvironment,
  setRepoForge,
  transitionUnit,
  unitBase,
  type Db,
} from "./store.js";
import { addProposal, createThread } from "./threads.js";

const fixtures = (f: string) => fileURLToPath(new URL(`./harness/fixtures/${f}`, import.meta.url));
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fixtures("fake-agent.mjs"), ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;
const who = { name: "t", email: "t@t" };
const project = "p" as ProjectId;
const repo = "testbed" as RepoId;

let db: Db;
let ctx: RunContext;
let boot: Bootstrap;
let root: string;
let origin: string;
let seed: string;

async function commitOn(branch: string, file: string, content = `${file}\n`): Promise<string> {
  await git(["fetch", "--quiet", "origin"], { cwd: seed });
  await git(["checkout", "--quiet", "-B", branch, `origin/${branch}`], { cwd: seed });
  writeFileSync(join(seed, file), content);
  await commitAll(seed, `add ${file}`, who);
  await git(["push", "--quiet", "origin", branch], { cwd: seed });
  return git(["rev-parse", "HEAD"], { cwd: seed });
}

async function newBranch(branch: string, file: string): Promise<string> {
  await git(["push", "--quiet", "origin", `refs/remotes/origin/master:refs/heads/${branch}`], { cwd: seed });
  return commitOn(branch, file);
}

const tip = (branch: string) => git(["rev-parse", `refs/heads/${branch}`], { gitDir: origin });
const filesOn = async (ref: string) => (await git(["ls-tree", "-r", "--name-only", ref], { gitDir: origin })).split("\n");
const contains = (ancestor: string, ref: string, gitDir = origin) =>
  git(["merge-base", "--is-ancestor", ancestor, ref], { gitDir }).then(
    () => true,
    () => false,
  );
const target = () => projectRepos(db, project)[0]!.target;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-target-"));
  const first = join(root, "first");
  mkdirSync(first, { recursive: true });
  writeFileSync(join(first, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "master"], { cwd: first });
  await commitAll(first, "init", who);
  origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", first, origin]);
  seed = join(root, "seed");
  await git(["clone", "--quiet", origin, seed]);
  await git(["config", "user.name", "t"], { cwd: seed });
  await git(["config", "user.email", "t@t"], { cwd: seed });
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: repo, url: origin, defaultBranch: "master" });
  addEnvironment(db, { id: "local", name: "local", provider: "local-process", capacity: 2 });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "all files landed", repos: [repo] });
  setProjectEnvironment(db, project, "local" as EnvironmentId);
  setMergePolicy(db, project, "auto");
  setSetting(db, "global", "", "forge.poll_seconds", 1);
  process.env.FAKE_MODE = "engine";
  process.env.FAKE_ORIGIN = origin;
});

afterEach(() => {
  for (const k of ["FAKE_WORKER_STUCK", "FAKE_GH_ORIGIN", "FAKE_GH_STATE"]) delete process.env[k];
  execFileSync("chmod", ["-R", "u+w", root]);
});

function onFakeGithub() {
  setRepoForge(db, repo, "gh", true);
  setSetting(db, "repo", "testbed", "forge.repo", "ultish/testbed");
  setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = join(root, "gh.json");
}

const briefs = (id: string = project) =>
  readdirSync(join(boot.home, "projects", id), { recursive: true, encoding: "utf8" })
    .filter((f) => /brief/.test(f) && f.endsWith(".md"))
    .map((f) => readFileSync(join(boot.home, "projects", id, f), "utf8"));

function newUnit(base?: string): Unit {
  const unit = addUnit(db, {
    projectId: project,
    type: "work",
    repoId: repo,
    base,
    goal: "write a",
    acceptance: ["a exists"],
    timeboxSeconds: 60,
    maxAttempts: 2,
  });
  transitionUnit(db, unit.id, "building", { round: { kind: "first" } });
  return unit;
}

const checkoutOf = (unit: Unit) => layout(boot).checkout(repo, project, unit.seq);
const seen = (unit: Unit, branch: string) => git(["rev-parse", `origin/${branch}`], { cwd: checkoutOf(unit) });

describe.each([["pushing"], ["pull requests"]])("a project with a target branch, on a repo that lands by %s", (route) => {
  it("starts, judges and lands every unit on the target branch and leaves master alone", async () => {
    await newBranch("release", "release-only.txt");
    if (route === "pull requests") onFakeGithub();
    await changeTargets(db, project, { testbed: "release" });
    process.env.FAKE_WORKER_STUCK = "U2";
    const master = await tip("master");

    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();

    const units = listUnits(db, project).filter((u) => u.type === "work");
    expect(units.map((u) => [u.state, u.base])).toEqual([
      ["merged", "release"],
      ["merged", "release"],
      ["merged", "release"],
    ]);
    expect(await tip("master")).toBe(master);
    const landed = await filesOn("release");
    expect(landed).toContain("release-only.txt");
    for (const u of units) {
      expect(landed.some((f) => f.endsWith(`p-U${u.seq}.txt`))).toBe(true);
      expect(await contains(u.mergedSha!, "release")).toBe(true);
    }
    if (route === "pull requests") {
      const prs = (JSON.parse(readFileSync(join(root, "gh.json"), "utf8")) as { prs: { base: string }[] }).prs;
      expect(prs.map((p) => p.base)).toEqual(["release", "release", "release"]);
    }
    const all = briefs();
    for (const header of ["# yagura plan brief", "# yagura brief\n", "# yagura brief: judge", "# yagura brief: unit lead"]) {
      const of = all.filter((b) => b.startsWith(header));
      expect(of.length, header).toBeGreaterThan(0);
      for (const b of of) expect(b).toContain("the target branch is `release`");
    }
  }, 90_000);
});

describe("a project with two repos", () => {
  const two = "two" as ProjectId;
  const lib = "lib" as RepoId;

  async function addLib() {
    const url = join(root, "lib.git");
    await git(["clone", "--quiet", "--bare", origin, url]);
    await git(["push", "--quiet", url, `${await commitOn("master", "old.txt")}:refs/heads/release`], { cwd: seed });
    writeFileSync(join(seed, "new.txt"), "new\n");
    await commitAll(seed, "add new.txt", who);
    await git(["push", "--quiet", url, "HEAD:refs/heads/release"], { cwd: seed });
    addRepo(db, { id: lib, url, defaultBranch: "master" });
    addProject(db, { id: two, name: "T", goal: "g", predicate: "x", repos: [repo, lib] });
    setProjectEnvironment(db, two, "local" as EnvironmentId);
  }

  async function briefsOfAUnitInTestbed(): Promise<string[]> {
    const unit = addUnit(db, {
      projectId: two,
      type: "work",
      repoId: repo,
      goal: "write a",
      acceptance: ["a exists"],
      timeboxSeconds: 60,
      maxAttempts: 2,
    });
    transitionUnit(db, unit.id, "building", { round: { kind: "first" } });
    await runWorkerRound(ctx, unit.id);
    await runJudgeRound(ctx, unit.id);
    await runLeadRound(ctx, unit.id, { trigger: "stuck", detail: "look" });
    const all = briefs(two);
    return ["# yagura brief\n", "# yagura brief: judge", "# yagura brief: unit lead"].map((header) => all.find((b) => b.startsWith(header))!);
  }

  it("tells the worker, judge and unit lead where to read another repo's target branch", async () => {
    await addLib();
    await changeTargets(db, two, { lib: "release" });
    for (const brief of await briefsOfAUnitInTestbed()) {
      expect(brief).toContain("In lib the target branch is `release`, not `master`");
      expect(brief).toContain("yagura git lib show origin/release:<path>");
      expect(brief).not.toContain("In testbed the target branch");
    }
    expect(await gitRead(db, boot, ["lib", "show", "origin/release:new.txt"])).toEqual({ code: 0, output: "new\n" });
  }, 60_000);

  it("says nothing about target branches when the project sets none", async () => {
    await addLib();
    for (const brief of await briefsOfAUnitInTestbed()) expect(brief).not.toContain("target branch is");
  }, 60_000);
});

describe("a worker's checkout", () => {
  it("sees the target branch's current tip, however it moved after the mirror was cloned, on a first round and a later one", async () => {
    const unit0 = newUnit();
    await runWorkerRound(ctx, unit0.id);
    await newBranch("release", "release-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const moved = await commitOn("release", "more.txt");

    const unit = newUnit();
    await runWorkerRound(ctx, unit.id);
    expect(await seen(unit, "release")).toBe(moved);
    expect(await contains(moved, "HEAD", checkoutOf(unit) + "/.git")).toBe(true);

    const later = await commitOn("release", "later.txt");
    transitionUnit(db, unit.id, "building", { round: { kind: "changes", findings: ["more"] } });
    await runWorkerRound(ctx, unit.id);
    expect(await seen(unit, "release")).toBe(later);
  }, 60_000);
});

async function rewrite(branch: string, file: string): Promise<string> {
  await git(["fetch", "--quiet", "origin"], { cwd: seed });
  await git(["checkout", "--quiet", "-B", branch, "origin/master"], { cwd: seed });
  writeFileSync(join(seed, file), `${file}\n`);
  await commitAll(seed, `rewrite ${branch}`, who);
  await git(["push", "--quiet", "--force", "origin", branch], { cwd: seed });
  return git(["rev-parse", "HEAD"], { cwd: seed });
}

describe("a target branch rewritten on the remote", () => {
  it("is seen at its new tip by a checkout that already exists and by a new one, after a force-push", async () => {
    await newBranch("release", "release-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const first = newUnit();
    await runWorkerRound(ctx, first.id);

    const forced = await rewrite("release", "forced.txt");
    transitionUnit(db, first.id, "building", { round: { kind: "changes", findings: ["more"] } });
    await runWorkerRound(ctx, first.id);
    expect(await seen(first, "release")).toBe(forced);

    const second = newUnit();
    await runWorkerRound(ctx, second.id);
    expect(await seen(second, "release")).toBe(forced);
  }, 60_000);

  it("is seen at its new tip when it was rewritten before the project made it a target", async () => {
    await newBranch("release", "release-only.txt");
    await runWorkerRound(ctx, newUnit().id);
    const forced = await rewrite("release", "forced.txt");
    await runWorkerRound(ctx, newUnit().id);
    await changeTargets(db, project, { testbed: "release" });
    const unit = newUnit();
    await runWorkerRound(ctx, unit.id);
    expect(await seen(unit, "release")).toBe(forced);
  }, 60_000);

  it("is seen at its new tip in a mirror that had already diverged from the remote before it was targeted", async () => {
    await newBranch("release", "release-only.txt");
    await runWorkerRound(ctx, newUnit().id);
    const forced = await rewrite("release", "forced.txt");
    // What an earlier yagura left behind: origin/release is current, the mirror's own release is still the old one.
    await git(["fetch", "--quiet", "origin"], { gitDir: layout(boot).mirror(repo) });
    await changeTargets(db, project, { testbed: "release" });
    const unit = newUnit();
    await runWorkerRound(ctx, unit.id);
    expect(await seen(unit, "release")).toBe(forced);
  }, 60_000);

  it("is seen at its new tip after it was deleted and later made again", async () => {
    await newBranch("release", "release-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    await runWorkerRound(ctx, newUnit().id);
    await git(["push", "--quiet", "origin", "--delete", "release"], { cwd: seed });
    await runWorkerRound(ctx, newUnit("master").id);
    const again = await rewrite("release", "again.txt");
    const unit = newUnit();
    await runWorkerRound(ctx, unit.id);
    expect(await seen(unit, "release")).toBe(again);
  }, 60_000);
});

describe("changing several targets at once", () => {
  it("saves none of them when one is refused", async () => {
    await newBranch("release", "release-only.txt");
    addRepo(db, { id: "other", url: origin + "/", defaultBranch: "master" });
    addProject(db, { id: "two" as ProjectId, name: "T", goal: "g", predicate: "x", repos: [repo, "other" as RepoId] });
    await expect(changeTargets(db, "two" as ProjectId, { testbed: "release", other: "gone" })).rejects.toThrow(/repo other has no branch gone/);
    expect(projectRepos(db, "two" as ProjectId).map((r) => r.target)).toEqual([null, null]);
  });
});

describe("changing a project's target branch", () => {
  it("keeps a started unit on the branch it began from and gives the next unit the new one, or master once cleared", async () => {
    await newBranch("release", "release-only.txt");
    await newBranch("next", "next-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const started = newUnit();
    await runWorkerRound(ctx, started.id);

    await changeTargets(db, project, { testbed: "next" });
    const next = await tip("next");
    await runJudgeRound(ctx, started.id);
    await checkReady(ctx, started.id);
    expect(getUnit(db, started.id)).toMatchObject({ state: "merged", base: "release" });
    expect(await contains(getUnit(db, started.id).mergedSha!, "release")).toBe(true);
    expect(await tip("next")).toBe(next);

    const second = newUnit();
    await runWorkerRound(ctx, second.id);
    expect(getUnit(db, second.id).base).toBe("next");
    expect(await filesOn(`yagura/p/u${second.seq}`)).toContain("next-only.txt");

    await changeTargets(db, project, { testbed: null });
    expect(target()).toBeNull();
    const third = newUnit();
    await runWorkerRound(ctx, third.id);
    expect(getUnit(db, third.id).base).toBe("master");
    const onThird = await filesOn(`yagura/p/u${third.seq}`);
    expect(onThird).not.toContain("release-only.txt");
    expect(onThird).not.toContain("next-only.txt");
  }, 90_000);

  it("leaves a unit that names its own base on that base", async () => {
    await newBranch("release", "release-only.txt");
    await newBranch("next", "next-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const unit = newUnit("next");
    await runWorkerRound(ctx, unit.id);
    const files = await filesOn(`yagura/p/u${unit.seq}`);
    expect(files).toContain("next-only.txt");
    expect(files).not.toContain("release-only.txt");
  }, 60_000);

  it("refuses a branch the remote does not have, naming the repo and the branch, and creates nothing", async () => {
    await expect(changeTargets(db, project, { testbed: "gone" })).rejects.toThrow(/repo testbed has no branch gone/);
    expect(target()).toBeNull();
    await expect(tip("gone")).rejects.toThrow();

    const unit = newUnit("gone");
    await expect(runWorkerRound(ctx, unit.id)).rejects.toThrow(/repo testbed has no branch gone/);
    expect(getUnit(db, unit.id).branch).toBeNull();
    await expect(tip("gone")).rejects.toThrow();
  });

  it("refuses a target for a repo the project does not use", async () => {
    addRepo(db, { id: "other", url: join(root, "other.git"), defaultBranch: "master" });
    await expect(changeTargets(db, project, { other: "master" })).rejects.toThrow(/p does not use other/);
  });
});

describe("a unit landed on a target branch", () => {
  it("is noticed as reverted when the revert lands on that branch", async () => {
    await newBranch("release", "release-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const unit = newUnit();
    await runWorkerRound(ctx, unit.id);
    await runJudgeRound(ctx, unit.id);
    await checkReady(ctx, unit.id);
    expect(await scanReverts(ctx, repo)).toEqual([]);

    await git(["fetch", "--quiet", "origin"], { cwd: seed });
    await git(["checkout", "--quiet", "-B", "release", "origin/release"], { cwd: seed });
    await git(["revert", "--no-edit", "-m", "1", getUnit(db, unit.id).mergedSha!], { cwd: seed });
    await git(["push", "--quiet", "origin", "release"], { cwd: seed });

    expect(await scanReverts(ctx, repo)).toEqual([expect.stringContaining(`p/U${unit.seq} was reverted`)]);
  }, 60_000);
});

describe("an existing home", () => {
  it("keeps started units on the default branch when it is upgraded, so a target set afterwards does not move them", async () => {
    await newBranch("release", "release-only.txt");
    const started = newUnit();
    const waiting = newUnit();
    db.prepare("UPDATE units SET branch = 'yagura/p/u1' WHERE id = ?").run(started.id);
    db.exec(
      "DROP INDEX events_unit; DROP INDEX events_attempt; DROP TABLE shot_diffs; DROP INDEX artifacts_sha; DROP INDEX evidence_runs_stdout; DROP INDEX evidence_runs_stderr; ALTER TABLE evidence_runs DROP COLUMN files_deleted; ALTER TABLE thread_sessions DROP COLUMN harness; ALTER TABLE project_repos DROP COLUMN target; DROP TABLE branch_revert_scans; DROP TABLE scope_changes; ALTER TABLE units DROP COLUMN auto_merge_at; ALTER TABLE units DROP COLUMN auto_merge_waiting; ALTER TABLE units DROP COLUMN run_next; UPDATE schema_version SET version = 16",
    );
    db.close();

    db = openStore(layout(boot).db);
    expect(target()).toBeNull();
    await changeTargets(db, project, { testbed: "release" });
    expect([unitBase(db, getUnit(db, started.id)), unitBase(db, getUnit(db, waiting.id))]).toEqual(["master", "release"]);
  });
});

describe("export and import", () => {
  it("keeps the target branches, and refuses a file naming a branch the remote lacks before changing anything", async () => {
    await newBranch("release", "release-only.txt");
    await changeTargets(db, project, { testbed: "release" });
    const file = exportDefinitions(db);

    const freshBoot = { ...boot, home: join(root, "fresh") };
    const fresh = openStore(layout(freshBoot).db);
    await importDefinitions({ db: fresh, boot: freshBoot }, file);
    expect(projectRepos(fresh, project).map((r) => [r.id, r.target])).toEqual([["testbed", "release"]]);

    const emptyBoot = { ...boot, home: join(root, "empty") };
    const empty = openStore(layout(emptyBoot).db);
    await expect(importDefinitions({ db: empty, boot: emptyBoot }, file.replace("testbed: release", "testbed: gone"))).rejects.toThrow(
      /repo testbed has no branch gone/,
    );
    expect(empty.prepare("SELECT COUNT(*) AS n FROM repos").get()).toEqual({ n: 0 });
  });
});

describe("a project proposal", () => {
  const proposal = (targets: Record<string, string>) =>
    ProposalBody.parse({ summary: "s", projects: [{ id: "queue", goal: "g", predicate: "x", repos: ["testbed"], target: targets }] });

  it("sets the target branches when the project is created", async () => {
    await newBranch("release", "release-only.txt");
    const body = proposal({ testbed: "release" });
    await checkProposalTargets(db, body);
    const id = addProposal(db, { threadId: createThread(db, { title: "t" }).id, messageId: null, body }).id;
    await applyProposal({ db, boot }, id);
    expect(projectRepos(db, "queue" as ProjectId).map((r) => r.target)).toEqual(["release"]);
  });

  it("is refused when it names a branch the remote lacks or a repo the project does not use", async () => {
    await expect(checkProposalTargets(db, proposal({ testbed: "gone" }))).rejects.toThrow(/repo testbed has no branch gone/);
    await expect(checkProposalTargets(db, proposal({ other: "master" }))).rejects.toThrow(/queue: target names other/);
  });

  it("is refused as an invalid proposal when the target's repo is neither registered nor proposed", async () => {
    const body = ProposalBody.parse({ summary: "s", projects: [{ id: "queue", goal: "g", predicate: "x", repos: ["nope"], target: { nope: "release" } }] });
    await expect(checkProposalTargets(db, body)).rejects.toThrow(ProposalInvalid);
  });
});
