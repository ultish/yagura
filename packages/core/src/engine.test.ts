import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeProject, type RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { EnvironmentId, ProjectId, RepoId } from "./domain.js";
import { scopePending } from "./store.js";
import { writeSpec } from "./spec.js";
import { recordDisagreement } from "./disagreements.js";
import { Engine } from "./engine.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { layout } from "./paths.js";
import { createThread, linkThreadProject, listMessages } from "./threads.js";
import {
  addEnvironment,
  addProject,
  addRepo,
  addUnit,
  transitionUnit,
  getProject,
  getRepo,
  getUnit,
  listGates,
  addGate,
  answerGate,
  listScopeChanges,
  setAndon,
  listAttempts,
  listUnits,
  openStore,
  setMergePolicy,
  setProjectEnvironment,
  setProjectStanding,
  setRepoForge,
  setRepoUrl,
  reopenProject,
  retryUnit,
  type Db,
} from "./store.js";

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
let origin: string;
let root: string;
const project = "p" as ProjectId;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-engine-"));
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
  addProject(db, { id: project, name: "P", goal: "g", predicate: "all files landed", repos: ["testbed" as RepoId] });
  addEnvironment(db, { id: "local", name: "local", provider: "local-process", capacity: 2 });
  setProjectEnvironment(db, project, "local" as EnvironmentId);
  setMergePolicy(db, project, "auto");
  setSetting(db, "global", "", "forge.poll_seconds", 1);
  process.env.FAKE_MODE = "engine";
  process.env.FAKE_ORIGIN = origin;
  ghState = join(root, "gh.json");
});

afterEach(() => {
  for (const k of [
    "FAKE_PR_MERGED_BY_HAND",
    "FAKE_GH_BIN",
    "FAKE_JUDGE_CHANGES",
    "FAKE_BASE_MOVE",
    "FAKE_JUDGE",
    "FAKE_WORKER_STUCK",
    "FAKE_DOCTOR",
    "FAKE_JUDGE_LEAVES",
    "FAKE_PIDS",
    "FAKE_LEAD",
  ])
    delete process.env[k];
  execFileSync("chmod", ["-R", "u+w", root]);
});

let ghState: string;
// The repo lands through pull requests on a fake GitHub over the same origin.
function onFakeGithub() {
  setRepoForge(db, "testbed" as RepoId, "gh", true);
  setSetting(db, "repo", "testbed", "forge.repo", "ultish/testbed");
  setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = ghState;
}
const ghPrs = () =>
  (JSON.parse(readFileSync(ghState, "utf8")) as { prs: { number: number; head: string; title: string; body: string; state: string; isDraft: boolean }[] }).prs;
const states = (unitId: number) =>
  (
    db.prepare("SELECT json_extract(data_json, '$.to') AS to_ FROM events WHERE type = 'unit.state' AND unit_id = ? ORDER BY id").all(unitId) as {
      to_: string;
    }[]
  ).map((r) => r.to_);
const workUnits = () => listUnits(db, project).filter((u) => u.type === "work");

describe("Engine", () => {
  it("never closes a standing project, even when the planner says its goal is met", async () => {
    setProjectStanding(db, project, true);
    writeSpec(db, project, "# Work\n\nLand the files.\n", "test");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(workUnits().length).toBeGreaterThan(0);
    expect(workUnits().every((u) => u.state === "merged")).toBe(true);
    expect(getProject(db, project).state).toBe("active");
  }, 60_000);

  it("wakes the lead of a stuck unit in a finished project when the developer disagrees with it", async () => {
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(getProject(db, project).state).toBe("closed");
    const id = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 2,
    }).id;
    transitionUnit(db, id, "building");
    transitionUnit(db, id, "stuck", { reason: "yagura failed", trigger: "engine" });
    process.env.FAKE_LEAD = "reply";
    recordDisagreement(db, { unitId: id, ref: "general", about: "x", reason: "y", action: "fix" }, () => true);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listAttempts(db, id).map((a) => [a.role, a.state])).toEqual([["lead", "handed_off"]]);
  }, 60_000);

  it("does not plan a standing project that has nothing to plan yet", async () => {
    setProjectStanding(db, project, true);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listUnits(db, project)).toEqual([]);
    expect(getProject(db, project).state).toBe("active");
  }, 30_000);

  it("stops starting work past 70% of the wall-clock budget, and raises an andon when it is spent", async () => {
    setSetting(db, "project", project, "project.budget_hours", 1);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE projects SET created_at = ? WHERE id = ?").run(ago(50), project);
    const log: string[] = [];
    const engine = new Engine(ctx, { projectId: project, tickMs: 50, log: (l) => log.push(l) });
    await engine.runUntilIdle();
    const work = listUnits(db, project).filter((u) => u.type === "work");
    expect(work.map((u) => u.state)).toEqual(["waiting", "waiting", "waiting"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM attempts a JOIN units u ON u.id = a.unit_id WHERE u.type = 'work'").get()).toEqual({ n: 0 });
    expect(log).toContain("  p: 83% of the wall-clock budget used; no new work starts, verified work keeps landing");
    db.prepare("UPDATE projects SET created_at = ? WHERE id = ?").run(ago(70), project);
    await engine.tick();
    expect(getProject(db, project).andonReason).toBe("the wall-clock budget of 1h is used up; what was verified has landed, and the rest waits for you");
  });

  it("raises an andon once the project's agents have spent its cost budget, and starts nothing after", async () => {
    setSetting(db, "project", project, "project.budget_usd", 0.025);
    const log: string[] = [];
    const engine = new Engine(ctx, { projectId: project, tickMs: 50, log: (l) => log.push(l) });
    await engine.runUntilIdle();
    const andon = getProject(db, project).andonReason;
    expect(andon).toMatch(
      /^the cost budget of \$0\.03 is used up \(\$0\.0\d spent\); running agents finish and nothing new starts\. Raise project\.budget_usd to continue$/,
    );
    const sessions = (db.prepare("SELECT COUNT(*) AS n FROM attempts").get() as { n: number }).n;
    expect(getProject(db, project).state).not.toBe("closed");
    await engine.tick();
    expect((db.prepare("SELECT COUNT(*) AS n FROM attempts").get() as { n: number }).n).toBe(sessions);

    setSetting(db, "project", project, "project.budget_usd", 100);
    setAndon(db, project, null);
    await engine.runUntilIdle();
    expect(listUnits(db, project).filter((u) => u.type === "work" && u.state === "merged")).toHaveLength(3);
  }, 60_000);

  it("takes a unit right the first time from its draft pull request to a merge commit on main", async () => {
    onFakeGithub();
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();

    const [a, b, c] = workUnits();
    expect(workUnits().map((u) => [u.goal, u.state])).toEqual([
      ["write a", "merged"],
      ["write b", "merged"],
      ["write c", "merged"],
    ]);
    expect(states(a!.id)).toEqual(["building", "judging", "ready", "merged"]);
    expect(listAttempts(db, a!.id).map((x) => x.role)).toEqual(["worker", "judge"]);
    expect(
      ghPrs()
        .map((p) => `${p.head} ${p.state} draft:${p.isDraft}`)
        .sort(),
    ).toEqual([`yagura/p/u${a!.seq} MERGED draft:false`, `yagura/p/u${b!.seq} MERGED draft:false`, `yagura/p/u${c!.seq} MERGED draft:false`]);
    const pr = ghPrs().find((p) => p.head === `yagura/p/u${a!.seq}`)!;
    expect(pr.title).toBe("write a");
    expect(pr.body).toMatch(new RegExp(`^write a\\n\\n## Acceptance\\n- a file exists\\n\\n## How it was made\\n`));
    expect(pr.body).toContain("- Allowed to merge by: the auto-merge policy of project p");
    expect(pr.body).toContain("- `true`: exit 0");
    expect(pr.body.endsWith(`Built by yagura: p/U${a!.seq}.`)).toBe(true);

    const merge = getUnit(db, a!.id).mergedSha!;
    const parents = (await git(["log", "-1", "--format=%P", merge], { gitDir: origin })).split(" ");
    expect(parents).toHaveLength(2);
    expect(parents[1]).toBe(getUnit(db, a!.id).approvedSha);
    const message = await git(["log", "-1", "--format=%B", merge], { gitDir: origin });
    expect(message).toMatch(
      new RegExp(
        `^p/U${a!.seq}: write a \\(#\\d\\)\\n\\nWorkers: A\\d+ \\(fake-model\\)\\nJudge: A\\d+ approved [0-9a-f]{10}, on run:\\d+\\nApproved-by: the auto-merge policy of project p$`,
      ),
    );
    expect(await git(["show", `main:app/a/p-U${a!.seq}.txt`], { gitDir: origin })).toBe("work");
    expect(getProject(db, project).state).toBe("closed");
  }, 60_000);

  it("adopts a pull request the developer merged by hand while the judge worked, instead of failing on it", async () => {
    onFakeGithub();
    process.env.FAKE_PR_MERGED_BY_HAND = "U2";
    process.env.FAKE_GH_BIN = fixtures("fake-gh.mjs");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();

    const [a] = workUnits();
    expect(states(a!.id)).toEqual(["building", "judging", "ready", "merged"]);
    const pr = (JSON.parse(readFileSync(ghState, "utf8")).prs as { head: string; mergeCommit: string }[]).find((p) => p.head === `yagura/p/u${a!.seq}`)!;
    expect(getUnit(db, a!.id).mergedSha).toBe(pr.mergeCommit);
    expect(await git(["log", "-1", "--format=%s", pr.mergeCommit], { gitDir: origin })).toBe("merged by hand");
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'engine.error'").get()).toEqual({ n: 0 });
  }, 60_000);

  it("acts on the verdict when the judge's checkout cannot be removed, and starts the next round on a clean one", async () => {
    onFakeGithub();
    process.env.FAKE_JUDGE_LEAVES = "locked";
    process.env.FAKE_JUDGE_CHANGES = "U2";
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();

    const u2 = workUnits().find((u) => u.seq === 2)!;
    expect(states(u2.id)).toEqual(["building", "judging", "building", "judging", "ready", "merged"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'engine.error'").get()).toEqual({ n: 0 });
    const [first, second] = listAttempts(db, u2.id).filter((x) => x.role === "judge");
    expect([first!.state, second!.state]).toEqual(["handed_off", "handed_off"]);
    expect(existsSync(join(first!.worktreePath!, "locked/file"))).toBe(true);
    expect(second!.worktreePath).not.toBe(first!.worktreePath);
    const failed = db.prepare("SELECT data_json FROM events WHERE type = 'checkout.remove_failed' AND attempt_id = ?").get(first!.id) as { data_json: string };
    expect(JSON.parse(failed.data_json).path).toBe(first!.worktreePath);
  }, 60_000);

  it("stops the processes a judge session and its runs left writing into the checkout", async () => {
    process.env.FAKE_JUDGE_LEAVES = "processes";
    process.env.FAKE_PIDS = join(root, "pids");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const pids = readFileSync(process.env.FAKE_PIDS, "utf8").trim().split("\n").map(Number);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    for (const pid of alive) process.kill(pid, "SIGKILL");
    expect(alive).toEqual([]);
    expect(workUnits().every((u) => u.state === "merged")).toBe(true);
  }, 60_000);

  it("sends a unit back to its own worker with the judge's findings, and merges it after the second judge approves", async () => {
    onFakeGithub();
    const planned = new Engine(ctx, { projectId: project, tickMs: 50 });
    process.env.FAKE_JUDGE_CHANGES = "U2";
    await planned.runUntilIdle();
    const u2 = workUnits().find((u) => u.seq === 2)!;
    expect(states(u2.id)).toEqual(["building", "judging", "building", "judging", "ready", "merged"]);
    const attempts = listAttempts(db, u2.id);
    expect(attempts.map((x) => [x.role, x.state])).toEqual([
      ["worker", "handed_off"],
      ["judge", "handed_off"],
      ["worker", "handed_off"],
      ["judge", "handed_off"],
    ]);
    expect(attempts[2]!.resumesAttemptId).toBe(attempts[0]!.id);
    const brief = (n: number) => readFileSync(layout(ctx.boot).brief(project, 2, n), "utf8");
    const [firstJudge, secondJudge] = [attempts[1]!, attempts[3]!];
    const ran = db.prepare("SELECT id FROM evidence_runs WHERE attempt_id = ?").get(firstJudge.id) as { id: number };
    expect(brief(firstJudge.n)).not.toContain("## SINCE THE LAST ROUND");
    const since = brief(secondJudge.n).split("## SINCE THE LAST ROUND")[1]!.split("\n## ")[0]!;
    expect(since).toContain(`gave a verdict on ${firstJudge.headSha}`);
    expect(since).toContain("app/a/p-U2.txt");
    expect(since).toContain(`run:${ran.id} on the head: \`true\` exit 0`);
    expect(await git(["show", `main:app/a/p-U2.txt`], { gitDir: origin })).toBe("work\n# fixed after findings: true");
    expect(ghPrs().filter((p) => p.head === "yagura/p/u2")).toHaveLength(1);
    const commits = await git(["log", "--format=%s", `${getUnit(db, u2.id).mergedSha}^2`, "--not", `${getUnit(db, u2.id).mergedSha}^1`], { gitDir: origin });
    expect(commits.split("\n")).toContain("fix after findings");
  }, 60_000);

  it("merges a base that moved cleanly into a waiting unit's branch, and merges that unit after", async () => {
    onFakeGithub();
    setSetting(db, "project", project, "project.max_in_flight", 1);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const based = db.prepare("SELECT unit_id FROM events WHERE type = 'unit.base_merged'").all() as { unit_id: number }[];
    expect(based.length).toBeGreaterThan(0);
    const unit = getUnit(db, based[0]!.unit_id as never);
    expect(unit.state).toBe("merged");
    const branchLog = await git(["log", "--format=%s", `${unit.mergedSha}^2`, "-3"], { gitDir: origin });
    expect(branchLog).toContain(`Merge main into yagura/p/u${unit.seq}`);
  }, 60_000);

  it("sends a conflict with the base back to the worker, who merges and resolves it, then the judge and the merge", async () => {
    onFakeGithub();
    process.env.FAKE_BASE_MOVE = "U2";
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const u2 = workUnits().find((u) => u.seq === 2)!;
    expect(states(u2.id)).toEqual(["building", "building", "judging", "ready", "merged"]);
    const conflict = db
      .prepare(
        "SELECT json_extract(data_json, '$.round.kind') AS kind, json_extract(data_json, '$.round.files') AS files FROM events WHERE type = 'unit.state' AND unit_id = ? ORDER BY id LIMIT 1 OFFSET 1",
      )
      .get(u2.id);
    expect(conflict).toEqual({ kind: "conflict", files: JSON.stringify(["app/a/p-U2.txt"]) });
    expect(await git(["show", "main:app/a/p-U2.txt"], { gitDir: origin })).toBe("work, merged with the base");
  }, 60_000);

  it("wakes the unit lead when a worker is stuck, and the fresh worker it starts takes the unit to a merge", async () => {
    process.env.FAKE_WORKER_STUCK = "U2";
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const u2 = workUnits().find((u) => u.seq === 2)!;
    expect(states(u2.id)).toEqual(["building", "stuck", "building", "judging", "ready", "merged"]);
    expect(listAttempts(db, u2.id).map((x) => x.role)).toEqual(["worker", "lead", "worker", "judge"]);
    expect(
      workUnits()
        .filter((u) => u.seq !== 2)
        .flatMap((u) => listAttempts(db, u.id).map((x) => x.role)),
    ).not.toContain("lead");
  }, 60_000);

  it("takes a unit from the lead's proposal to narrow it, through the developer's yes and the planner's cover, to a merge", async () => {
    const id = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "write wide",
      acceptance: ["the first outcome", "the second outcome"],
      timeboxSeconds: 60,
      maxAttempts: 4,
    }).id;
    process.env.FAKE_WORKER_STUCK = "U1";
    process.env.FAKE_LEAD = "rescope";
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const gate = listGates(db, project, "open").find((g) => g.unitId === id)!;
    expect(gate.kind).toBe("lead");
    expect(listAttempts(db, id).map((a) => a.role)).toEqual(["worker", "lead"]);
    expect(getUnit(db, id).state).toBe("stuck");
    expect(scopePending(db, id)).toBe(false);

    delete process.env.FAKE_LEAD;
    delete process.env.FAKE_WORKER_STUCK;
    answerGate(db, gate.id, "agree");
    expect(getUnit(db, id).acceptance).toEqual(["the first outcome"]);
    expect(scopePending(db, id)).toBe(true);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();

    expect(scopePending(db, id)).toBe(false);
    expect(listScopeChanges(db, { unitId: id }).map((c) => c.state)).toEqual(["applied"]);
    const tail = workUnits().find((u) => u.goal === "write scope-tail")!;
    expect(tail.state).toBe("merged");
    expect(getUnit(db, id).state).toBe("merged");
  }, 90_000);

  it("starts no worker or judge on a building or judging unit while the unit lead's question waits for the developer", async () => {
    const make = (goal: string) =>
      addUnit(db, { projectId: project, type: "work", repoId: "testbed" as RepoId, goal, acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 4 }).id;
    const building = make("write held-build");
    transitionUnit(db, building, "building");
    addGate(db, { projectId: project, unitId: building, kind: "lead", question: "Narrow it?", options: ["agree", "disagree"] });
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listAttempts(db, building)).toEqual([]);
    expect(getUnit(db, building).state).toBe("building");
  }, 60_000);

  it("sticks a unit that crashes before it starts instead of starting it again every tick", async () => {
    setSetting(db, "project", project, "role.worker.harness", "missing-harness");
    const log: string[] = [];
    await new Engine(ctx, { projectId: project, tickMs: 50, log: (l) => log.push(l) }).runUntilIdle();
    const work = listUnits(db, project).filter((u) => u.type === "work");
    expect(work.filter((u) => u.state === "stuck").length).toBeGreaterThan(0);
    expect(log.filter((l) => l.startsWith("✗ worker")).length).toBe(work.filter((u) => u.state === "stuck").length);
    expect(db.prepare("SELECT data_json FROM events WHERE type = 'unit.state' AND json_extract(data_json, '$.to') = 'stuck' LIMIT 1").get()).toEqual({
      data_json: JSON.stringify({ from: "building", to: "stuck", reason: "engine error: no adapter for harness missing-harness", trigger: "engine" }),
    });
  });

  it("records a planning round that throws before the planner runs, retries it, and raises an andon that says why", async () => {
    setRepoUrl(db, "testbed" as RepoId, join(root, "no-such-origin.git"));
    const log: string[] = [];
    await new Engine(ctx, { projectId: project, tickMs: 50, log: (l) => log.push(l) }).runUntilIdle();
    const drains = db.prepare("SELECT applied, rejection, finished_at FROM drains WHERE project_id = ? ORDER BY id").all(project) as {
      applied: number;
      rejection: string | null;
      finished_at: string | null;
    }[];
    expect(drains).toHaveLength(3);
    expect(drains.every((d) => d.applied === 0 && d.finished_at && d.rejection)).toBe(true);
    expect(listUnits(db, project).filter((u) => u.type === "plan" && u.state === "stuck")).toHaveLength(3);
    expect(getProject(db, project).andonReason).toMatch(/^planner failed to produce a valid plan 3 times in a row; last: .*no-such-origin/);
    expect(log.filter((l) => l.startsWith("✗ plan p: failed:")).length).toBe(3);

    // Retrying a stuck planning round once the cause is fixed clears the andon and plans again.
    const [older, , last] = listUnits(db, project).filter((u) => u.type === "plan");
    setRepoUrl(db, "testbed" as RepoId, origin);
    retryUnit(db, last!.id, "the origin is back");
    expect(getUnit(db, last!.id).state).toBe("dropped");
    expect(getProject(db, project).andonReason).toBeNull();
    expect(() => retryUnit(db, last!.id, "")).toThrow(/is dropped; only a stuck unit/);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect((db.prepare("SELECT applied FROM drains WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(project) as { applied: number }).applied).toBe(1);
    expect(listUnits(db, project).some((u) => u.type === "work")).toBe(true);
    expect(getUnit(db, older!.id).state).toBe("stuck");
  }, 60_000);

  it("plans nothing for a project closed by hand, and plans again once it is reopened", async () => {
    closeProject(db, project);
    expect(getProject(db, project).state).toBe("closed");
    expect(() => closeProject(db, project)).toThrow(/already closed/);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listUnits(db, project)).toEqual([]);
    reopenProject(db, project);
    expect(getProject(db, project)).toMatchObject({ state: "active", closedAt: null });
    expect(() => reopenProject(db, project)).toThrow(/not closed/);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listUnits(db, project).length).toBeGreaterThan(0);
  }, 60_000);

  it("does not start work while the project's andon is raised", async () => {
    const { setAndon } = await import("./store.js");
    setAndon(db, project, "investigating a bad deploy");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listUnits(db, project)).toEqual([]);
  });

  it("reports the same andon reason again when cleared and re-rung between ticks", async () => {
    const { id } = createThread(db, { title: "Watch project" });
    linkThreadProject(db, id, project);
    const engine = new Engine(ctx, { projectId: project, tickMs: 10 });
    const reason = "investigating a bad deploy";
    const headline = `**p has stopped (andon):** ${reason}`;
    const stopReports = () => listMessages(db, id).map((message) => [message.role, message.body.split("\n")[0]]);
    const gates = () => listGates(db, project).filter((gate) => gate.kind === "report");

    setAndon(db, project, reason);
    await engine.runUntilIdle();
    expect(stopReports()).toEqual([["system", headline]]);
    expect(gates().map((gate) => [gate.state, gate.options])).toEqual([["open", ["seen"]]]);

    setAndon(db, project, null);
    setAndon(db, project, reason);
    await engine.runUntilIdle();
    expect(stopReports()).toEqual([
      ["system", headline],
      ["system", headline],
    ]);
    expect(gates().map((gate) => [gate.state, gate.answer, gate.options])).toEqual([
      ["answered", "seen", ["seen"]],
      ["open", null, ["seen"]],
    ]);
  });

  it("starts project work on the configured backup during a Claude usage hold", async () => {
    const { holdHarness } = await import("./limits.js");
    setSetting(db, "global", "", "harness.order", ["claude"]);
    setSetting(db, "project", project, "harness.order", ["claude", "codex"]);
    ctx.adapters.codex = { ...fake, id: "codex" };
    holdHarness(db, "claude", new Date(Date.now() + 3_600_000).toISOString(), "usage limit");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const attempts = listUnits(db, project).flatMap((unit) => listAttempts(db, unit.id));
    expect(attempts.length).toBeGreaterThan(0);
    expect([...new Set(attempts.map((attempt) => attempt.harness))]).toEqual(["codex"]);
  }, 60_000);

  it("starts no agent while the account's usage limit holds, says so once, and carries on when it clears", async () => {
    const { clearHold, holdHarness } = await import("./limits.js");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    holdHarness(db, "claude", until, "You've hit your session limit");
    const log: string[] = [];
    const engine = new Engine(ctx, { projectId: project, tickMs: 50, log: (l) => log.push(l) });
    await engine.runUntilIdle();
    await engine.tick();
    expect(listUnits(db, project)).toEqual([]);
    expect(log.filter((l) => l.includes("usage limit on claude: no new claude agents until"))).toHaveLength(1);
    expect(clearHold(db, "claude")).toBe(true);
    await engine.runUntilIdle();
    expect(listUnits(db, project).length).toBeGreaterThan(0);
  }, 60_000);
});

describe("doctor runs", () => {
  const env = "local" as EnvironmentId;
  const testbed = "testbed" as RepoId;

  it("run once per repo when a project is set up on the environment, take no unit number, and their proven actions reach the briefs", async () => {
    const { listActions } = await import("./actions.js");
    const { listDoctorRuns } = await import("./doctor.js");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(listDoctorRuns(db, env).map((r) => [`D${r.id}`, r.repoId, r.trigger, r.projectId, r.state, r.report])).toEqual([
      ["D1", "testbed", "setup", "p", "done", { works: ["tests: test"], fails: [], unknown: [] }],
    ]);
    expect(listUnits(db, project).map((u) => [u.seq, u.type])).toEqual([
      [1, "plan"],
      [2, "work"],
      [3, "work"],
      [4, "work"],
      [5, "plan"],
    ]);
    expect(listActions(db, env).map((a) => [a.name, a.repoId, a.state, a.author])).toEqual([["test", "testbed", "proven", "doctor"]]);
  }, 60_000);

  it("wake once for a broken action, never again for their own failed fix, and whenever the developer asks, closed projects included", async () => {
    const { findAction, reportBroken } = await import("./actions.js");
    const { doctorWakes, requestDoctor, runDoctor } = await import("./doctor.js");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    expect(getProject(db, project).state).toBe("closed");
    reportBroken(db, findAction(db, env, testbed, "test")!.id, "gradle: command not found", null);
    expect(doctorWakes(db, env)).toEqual([
      { repoId: "testbed", trigger: "broken", detail: "An action for this repo is broken.\n- test: gradle: command not found", projectId: null },
    ]);
    process.env.FAKE_DOCTOR = "fail";
    expect((await runDoctor(ctx, env, doctorWakes(db, env)[0]!)).report).toEqual({ works: [], fails: ["tests: the fake command failed"], unknown: [] });
    expect(findAction(db, env, testbed, "test")!.state).toBe("broken");
    expect(doctorWakes(db, env)).toEqual([]);
    requestDoctor(db, env, "nexus is back up");
    expect(doctorWakes(db, env)).toEqual([
      { repoId: "testbed", trigger: "asked", detail: "The developer asked for a doctor.\nThey said: nexus is back up", projectId: null },
    ]);
  }, 90_000);
});
