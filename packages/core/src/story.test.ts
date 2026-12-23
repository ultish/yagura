import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { EnvironmentId, IsoTime, ProjectId, RepoId, Sha } from "./domain.js";
import { saveMergeRequest } from "./forge.js";
import { Engine } from "./engine.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { layout } from "./paths.js";
import { putRecord } from "./records.js";
import { proposeRescope } from "./scope.js";
import { unitStory } from "./story.js";
import {
  addEnvironment,
  addGate,
  addProject,
  addUnitNote,
  answerGate,
  addRepo,
  addUnit,
  createAttempt,
  getUnit,
  listUnits,
  openStore,
  recordEvent,
  setMergePolicy,
  setProjectEnvironment,
  setRepoForge,
  setUnitBranch,
  transitionUnit,
  updateAttempt,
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
const project = "p" as ProjectId;
let db: Db;
let ctx: RunContext;
let boot: Bootstrap;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "yagura-story-"));
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", { name: "t", email: "t@t" });
  const origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "testbed", url: origin, defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "all files landed", repos: ["testbed" as RepoId] });
  addEnvironment(db, { id: "local", name: "local", provider: "local-process", capacity: 2 });
  setProjectEnvironment(db, project, "local" as EnvironmentId);
  setMergePolicy(db, project, "auto");
  setSetting(db, "global", "", "forge.poll_seconds", 1);
  setRepoForge(db, "testbed" as RepoId, "gh", true);
  setSetting(db, "repo", "testbed", "forge.repo", "ultish/testbed");
  setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
  Object.assign(process.env, {
    FAKE_MODE: "engine",
    FAKE_ORIGIN: origin,
    FAKE_GH_ORIGIN: origin,
    FAKE_GH_STATE: join(root, "gh.json"),
    FAKE_JUDGE_CHANGES: "U2",
  });
});

afterEach(() => {
  delete process.env.FAKE_JUDGE_CHANGES;
});

describe("unitStory", () => {
  it("includes a queued attempt before it starts", () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 3,
    });
    const queued = createAttempt(db, unit.id, "claude", null);

    expect(unitStory(db, boot, unit).agents).toMatchObject([
      { attemptId: queued.id, agentNo: queued.agentNo, state: "queued", outcome: "queued", startedAt: null },
    ]);
  });

  it("reports the running judge state alongside its recorded verdict", () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 3,
    });
    const judge = createAttempt(db, unit.id, "claude", null);
    const startedAt = "2026-01-01T00:00:00.000Z" as IsoTime;
    updateAttempt(db, judge.id, { role: "judge", state: "running", startedAt });
    putRecord(db, judge.id, "judge", "", { verdict: "changes", runs: [], findings: ["app.ts:1 Wrong result"], stalePages: [], question: null, afterCi: false });

    expect(unitStory(db, boot, unit).agents).toMatchObject([
      { attemptId: judge.id, state: "running", outcome: "changes", startedAt, endedAt: null, note: "app.ts:1 Wrong result" },
    ]);
  });

  it("lists each agent with the context peak stored for its attempt", async () => {
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const u2 = listUnits(db, project).find((u) => u.type === "work" && u.seq === 2)!;
    const agents = unitStory(db, boot, u2).agents;
    const stored = db.prepare("SELECT id, context_peak AS peak FROM attempts").all() as { id: number; peak: number }[];
    expect(agents.length).toBeGreaterThan(0);
    for (const a of agents) expect(a.contextPeak).toBe(stored.find((r) => r.id === a.attemptId)!.peak);
    expect(agents.some((a) => a.contextPeak > 0)).toBe(true);
  }, 60_000);

  it("tells a unit sent back once as two rounds, each a worker then a judge, ending in the merge", async () => {
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const u2 = listUnits(db, project).find((u) => u.type === "work" && u.seq === 2)!;
    const story = unitStory(db, boot, u2);

    expect(story.moves.map((m) => `${m.from}>${m.to}`)).toEqual([
      "waiting>building",
      "building>judging",
      "judging>building",
      "building>judging",
      "judging>ready",
      "ready>merged",
    ]);
    expect(story.rounds.map((r) => r.text)).toEqual(["Round 1 · first build", "Round 2 · sent back by the judge"]);
    const path = story.entries.filter((e) => e.actor !== "planner" && e.status?.text !== "base merged");
    expect(path.map((e) => [e.round, e.state, e.actor, e.status?.text])).toEqual([
      [1, "building", "worker", "handed off"],
      [1, "building", "yagura", "draft"],
      [1, "judging", "judge", "changes"],
      [2, "building", "worker", "handed off"],
      [2, "judging", "judge", "approved"],
      [2, "ready", "yagura", "ready"],
      [2, "merged", "yagura", "merged"],
    ]);
    const [first, , sentBack, again, approved] = path;
    expect(sentBack!.body).toBe("Sent it back with 1 finding.");
    expect(sentBack!.lines.map((l) => l.text)).toEqual(["app:1 U2 must say it was fixed"]);
    expect(again!.body).toMatch(new RegExp(`^Resumed A${first!.attempt!.agentNo}'s session`));
    expect(again!.body).toMatch(/\. .+ Handed off at [0-9a-f]{7}\.$/);
    expect(approved!.lines.map((l) => [l.text, l.checks])).toEqual([
      [expect.stringMatching(/^run:\d+ `true` · exit 0$/), [{ ok: true, text: "checked by yagura against runs it recorded" }]],
    ]);
    expect(story.pr).toMatchObject({ number: expect.any(Number), draft: false });
    expect(story.now).toEqual({ headline: `Merged into main as ${u2.mergedSha!.slice(0, 7)}.`, detail: [`2 rounds of work, PR #${story.pr!.number}.`] });
  }, 60_000);

  it("says a ready unit is held while its unit lead's question to the developer is open", () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 3,
    });
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, unit.id, to);
    expect(unitStory(db, boot, getUnit(db, unit.id)).now.headline).toBe("Approved. Waits for CI and the merge.");
    addGate(db, { projectId: project, unitId: unit.id, kind: "lead", question: "U1's unit lead asks: which Nexus?", options: [] });
    const now = unitStory(db, boot, getUnit(db, unit.id)).now;
    expect(now.headline).toBe("Approved, but held by an open question to you.");
    expect(now.detail).toContain("Its unit lead asks you: U1's unit lead asks: which Nexus?");
  });

  it("shows a withdrawn question, a planner retry and a narrowed scope on the timeline", () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["one", "two"],
      timeboxSeconds: 60,
      maxAttempts: 3,
    });
    for (const to of ["building", "judging", "stuck"] as const) transitionUnit(db, unit.id, to);
    addGate(db, { projectId: project, unitId: unit.id, kind: "lead", question: "narrow it?", options: [] });
    addUnitNote(db, unit.id, "Planner: carry on");
    transitionUnit(db, unit.id, "waiting", { by: "planner", drain: null });
    transitionUnit(db, unit.id, "stuck");
    const change = proposeRescope(db, getUnit(db, unit.id), { keep: [{ n: 1, text: null }], drop: [2], reason: "too big" });
    answerGate(db, change.gateId!, "agree");
    const said = unitStory(db, boot, getUnit(db, unit.id)).entries.map((e) => `${e.status?.text}: ${e.body}`);
    expect(said).toContain("planner retried: Planner: carry on");
    expect(said).toContain("question withdrawn: Your unit lead's question was withdrawn without an answer: the unit went waiting.");
    expect(said).toContain("scope narrowed: You agreed. Dropped from this unit: 2. two.");
  });

  it("links the branch and the pull request in the line that says it opened one", () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 3,
    });
    setUnitBranch(db, unit.id, "yagura/p/u1");
    const mr = {
      unitId: unit.id,
      forge: "gh" as const,
      forgeRepo: "ultish/testbed",
      number: 22,
      url: "https://github.com/ultish/testbed/pull/22",
      branch: "yagura/p/u1",
      headSha: "a".repeat(40) as Sha,
      baseSha: "b".repeat(40) as Sha,
    };
    saveMergeRequest(db, mr);
    recordEvent(db, "pr.opened", { projectId: project, unitId: unit.id }, { number: 22 });
    const body = () => unitStory(db, boot, getUnit(db, unit.id)).entries.find((e) => e.status?.text === "draft")?.body;
    expect(body()).toBe(
      "Pushed [yagura/p/u1](https://github.com/ultish/testbed/tree/yagura/p/u1) and opened [PR #22](https://github.com/ultish/testbed/pull/22) as a draft.",
    );
    saveMergeRequest(db, { ...mr, forge: "glab" as const, number: 3, url: "https://gitlab.example.com/team/testbed/-/merge_requests/3" });
    recordEvent(db, "pr.opened", { projectId: project, unitId: unit.id }, { number: 3 });
    expect(
      unitStory(db, boot, getUnit(db, unit.id))
        .entries.filter((e) => e.status?.text === "draft")
        .at(-1)?.body,
    ).toBe(
      "Pushed [yagura/p/u1](https://gitlab.example.com/team/testbed/-/tree/yagura/p/u1) and opened [PR #3](https://gitlab.example.com/team/testbed/-/merge_requests/3) as a draft.",
    );
  });

  it("keeps the forge's whole error on a unit stuck because the pull request could not be opened", async () => {
    const bin = join(boot.home, "..", "failing-gh");
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1 $2" = "pr create" ]; then echo 'could not create' >&2; echo 'the reason is on this line' >&2; exit 1; fi\nexec '${process.execPath}' '${fixtures("fake-gh.mjs")}' "$@"\n`,
      { mode: 0o755 },
    );
    setSetting(db, "global", "", "forge.gh_bin", bin);
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const stuck = listUnits(db, project).find((u) => u.type === "work" && u.state === "stuck")!;
    const entry = unitStory(db, boot, stuck).entries.find((e) => e.status?.text === "stuck")!;

    expect(entry.body).toBe(`engine error: ${bin} pr create failed: could not create`);
    expect(entry.detail).toMatch(/\n\$ \S+failing-gh pr create --repo .*\ncould not create\nthe reason is on this line$/);
  }, 60_000);
});
