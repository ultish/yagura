import { normalizeAcceptance } from "./verify-guide.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { setSetting, type Bootstrap } from "./config.js";
import type { EnvironmentId, ProjectId, RepoId, UnitId } from "./domain.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { claudeAdapter, parseClaudeLine } from "./harness/claude.js";
import { addSteer, listSteers } from "./steer.js";
import { unitStory } from "./story.js";
import { layout } from "./paths.js";
import { runWorkerRound, type RunContext } from "./runner.js";
import { setValue } from "./envvalues.js";
import { setAnswers } from "./actions.js";
import { addDeveloperNote } from "./notes.js";
import { promptHistory } from "./prompt-history.js";
import { setPromptText } from "./prompts.js";
import { getRecord, putRecord } from "./records.js";
import {
  addEnvironment,
  addProject,
  addRepo,
  addUnit,
  getUnit,
  getUnitBySeq,
  listUnits,
  listAttempts,
  openStore,
  createAttempt,
  updateAttempt,
  setProjectEnvironment,
  transitionUnit,
  type Db,
} from "./store.js";

const fakeAgent = fileURLToPath(new URL("./harness/fixtures/fake-agent.mjs", import.meta.url));
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;
// The yagura CLI on each session's PATH, as the daemon gives it, so the fake agent records its work through it.
const cli = [process.execPath, "--import", tsx, fileURLToPath(new URL("./harness/fixtures/evidence-shim.ts", import.meta.url))];
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fakeAgent, ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};

let db: Db;
let boot: Bootstrap;
const project = "p" as ProjectId;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "yagura-run-"));
  const origin = join(root, "origin");
  mkdirSync(join(origin, "app"), { recursive: true });
  writeFileSync(join(origin, "app/orders.py"), "x = 1\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: origin });
  await commitAll(origin, "init", { name: "t", email: "t@t" });
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "testbed", url: origin, defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "pred", repos: ["testbed" as RepoId] });
});

async function run(mode: string, timeboxSeconds = 60) {
  process.env.FAKE_MODE = mode;
  const unit = addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "testbed" as RepoId,
    goal: "Implement apply_discount",
    acceptance: ["SAVE10 takes 10% off"],
    timeboxSeconds,
    maxAttempts: 2,
  });
  const attempt = await startRound(unit.id);
  return { unit: getUnit(db, unit.id), attempt, paths: layout(boot) };
}

// The engine's move from waiting to a worker's first round, then the round itself; resolves with the round's attempt.
async function startRound(unitId: UnitId, ctx: RunContext = { db, boot, adapters: { claude: fake }, cli }) {
  transitionUnit(db, unitId, "building", { round: { kind: "first" } });
  await runWorkerRound(ctx, unitId);
  return listAttempts(db, unitId).at(-1)!;
}

describe("runWorkerRound", () => {
  it("stores on the attempt the largest request an endpoint reports only at the end of each response", async () => {
    const log = fileURLToPath(new URL("./harness/fixtures/claude-partial-zero-input.derived.jsonl", import.meta.url));
    const replay: HarnessAdapter = { ...fake, command: () => ({ argv: ["/bin/cat", log], stdin: "" }) };
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    const attempt = await startRound(unit.id, { db, boot, adapters: { claude: replay }, cli });
    expect(attempt.contextPeak).toBe(19577);
  });

  it("runs an agent in the unit's own checkout and records a clean handoff", async () => {
    const { unit, attempt, paths } = await run("success");
    expect(unit.state).toBe("judging");
    expect(listUnits(db, project).filter((u) => u.type !== "work")).toEqual([]);
    expect(attempt.skills).toEqual([
      "yagura:yagura-worker",
      "pstack:poteto-mode",
      "pstack:principle-prove-it-works",
      "pstack:principle-test-behavior-not-implementation",
    ]);
    expect(attempt.missingSkills).toEqual([]);
    expect(attempt).toMatchObject({
      state: "handed_off",
      handoffStatus: "done",
      model: "fake-model",
      contextPeak: 1200,
      costUsd: 0.01,
    });
    expect(attempt.pluginVersions).toEqual({ pstack: "0.5.0", yagura: "0.1.0" });
    expect(attempt.headSha).not.toBe(attempt.baseSha);
    expect(readFileSync(join(attempt.worktreePath!, "app/orders.py"), "utf8")).toContain("brief had GOAL: true");
    expect(readFileSync(paths.brief(project, 1, 1), "utf8")).toContain("## ACCEPTANCE\n- SAVE10 takes 10% off");
    expect(getRecord(db, attempt.id, "handoff")).toMatchObject({ status: "done", did: ["edited app/orders.py"] });
    expect(readFileSync(paths.handoff(project, 1, 1), "utf8")).toMatch(/^Handing off success\./);
    expect(
      readFileSync(paths.log(project, 1, 1), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(8);
    expect(await git(["log", "-1", "--format=%s"], { cwd: attempt.worktreePath! })).toBe("fake agent work");
    expect(await git(["diff", "--name-only", attempt.baseSha!, "HEAD"], { cwd: attempt.worktreePath! })).toBe("app/orders.py");
    expect(await git(["status", "--porcelain"], { cwd: attempt.worktreePath! })).toBe("");
    expect(readFileSync(paths.leftovers(project, 1, 1), "utf8")).toContain("app/notes.txt");
  });

  it("gives the worker the developer's notes verbatim, as corrections that override the unit", async () => {
    process.env.FAKE_MODE = "success";
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "run `pnpm run generate`",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 2,
    });
    const note = "It is `pnpm run codegen`,\n\nnot generate.";
    addDeveloperNote(db, getUnit(db, unit.id), note, () => true);
    const attempt = await startRound(unit.id);
    const brief = readFileSync(layout(boot).brief(project, unit.seq, attempt.n), "utf8");
    expect(brief).toContain("## THE DEVELOPER'S NOTES\n");
    expect(brief).toContain("override the goal, acceptance and context where they conflict");
    expect(brief).toContain(`\n---\n${note}\n---\n`);
  });

  it("records the note version each worker's brief carried, keeping it for a resumed session that reads no new brief", async () => {
    setPromptText(db, boot, "project", project, "worker", "notes", "Use tabs.");
    const first = await run("success");
    setPromptText(db, boot, "project", project, "worker", "notes", "Use spaces.");
    const later = await run("success");
    transitionUnit(db, first.unit.id, "building", { round: { kind: "changes", findings: ["app/orders.py:1 wrong"] } });
    await runWorkerRound({ db, boot, adapters: { claude: fake }, cli }, first.unit.id);
    const resumed = listAttempts(db, first.unit.id).at(-1)!;

    expect(resumed.resumesAttemptId).toBe(first.attempt.id);
    const { notes } = promptHistory(db, boot, project, "worker");
    const textOf = (sha: string | null) => notes.find((v) => v.sha === sha)!.text;
    expect([first.attempt, later.attempt, resumed].map((a) => textOf(a.notesSha))).toEqual(["Use tabs.\n", "Use spaces.\n", "Use tabs.\n"]);
    expect(readFileSync(layout(boot).brief(project, later.unit.seq, 1), "utf8")).toContain("Use spaces.");
  });

  describe("expert model escalation", () => {
    const rejectAndRebuild = async (unitId: UnitId, seen: { model: string | null; resume?: string }[]) => {
      const judge = createAttempt(db, unitId, "claude", null);
      updateAttempt(db, judge.id, { role: "judge", state: "handed_off" });
      putRecord(db, judge.id, "judge", "", {
        verdict: "changes",
        runs: [],
        findings: ["app/orders.py:1 wrong"],
        stalePages: [],
        question: null,
        afterCi: false,
      });
      transitionUnit(db, unitId, "building", { round: { kind: "changes", findings: ["app/orders.py:1 wrong"] } });
      const spy: HarnessAdapter = { ...fake, command: (r) => (seen.push({ model: r.model, resume: r.resume }), fake.command(r)) };
      await runWorkerRound({ db, boot, adapters: { claude: spy }, cli }, unitId);
      return listAttempts(db, unitId).at(-1)!;
    };
    const firstRound = async (seen: { model: string | null; resume?: string }[]) => {
      process.env.FAKE_MODE = "success";
      const unit = addUnit(db, {
        projectId: project,
        type: "work",
        repoId: "testbed" as RepoId,
        goal: "g",
        acceptance: ["a"],
        timeboxSeconds: 60,
        maxAttempts: 2,
      });
      const spy: HarnessAdapter = { ...fake, command: (r) => (seen.push({ model: r.model, resume: r.resume }), fake.command(r)) };
      await startRound(unit.id, { db, boot, adapters: { claude: spy }, cli });
      return unit.id;
    };

    it("uses the default model every round when no expert model is set", async () => {
      setSetting(db, "global", "", "role.worker.model", "cheap");
      const seen: { model: string | null; resume?: string }[] = [];
      const id = await firstRound(seen);
      for (let i = 0; i < 3; i++) await rejectAndRebuild(id, seen);
      expect(seen.map((s) => s.model)).toEqual(["cheap", "cheap", "cheap", "cheap"]);
      expect(seen.slice(1).every((s) => s.resume)).toBe(true);
    });

    it("runs rounds 1 and 2 on the default model and round 3 on the expert, in a fresh session with the findings", async () => {
      setSetting(db, "global", "", "role.worker.model", "cheap");
      setSetting(db, "global", "", "role.worker.expert_model", "smart");
      const seen: { model: string | null; resume?: string }[] = [];
      const id = await firstRound(seen);
      const second = await rejectAndRebuild(id, seen);
      const third = await rejectAndRebuild(id, seen);
      const fourth = await rejectAndRebuild(id, seen);
      expect(seen.map((s) => s.model)).toEqual(["cheap", "cheap", "smart", "smart"]);
      expect(seen[1]!.resume).toBeTruthy();
      expect(seen[2]!.resume).toBeUndefined();
      expect(third.resumesAttemptId).toBeNull();
      expect(readFileSync(layout(boot).brief(project, 1, third.n), "utf8")).toContain("app/orders.py:1 wrong");
      expect(seen[3]!.resume).toBeTruthy();
      expect(fourth.resumesAttemptId).toBe(third.id);
      expect(second.resumesAttemptId).not.toBeNull();
    });

    it("does not count a crashed worker attempt toward the threshold", async () => {
      setSetting(db, "global", "", "role.worker.model", "cheap");
      setSetting(db, "global", "", "role.worker.expert_model", "smart");
      const seen: { model: string | null; resume?: string }[] = [];
      const id = await firstRound(seen);
      const crashed = createAttempt(db, id, "claude", null);
      updateAttempt(db, crashed.id, { role: "worker", state: "failed" });
      await rejectAndRebuild(id, seen);
      expect(seen.map((s) => s.model)).toEqual(["cheap", "cheap"]);
    });
  });

  it("gives the agent the environment's values with their notes", async () => {
    addEnvironment(db, { id: "dev", name: "dev", provider: "local-process", capacity: 1 });
    setProjectEnvironment(db, project, "dev" as EnvironmentId);
    setAnswers(db, "dev" as EnvironmentId, { other: "deps run in the cluster" });
    setValue(db, "dev" as EnvironmentId, { name: "MARKER", value: "edited by fake agent", note: "the text every fake edit starts with" });
    const { unit, attempt, paths } = await run("success");
    const brief = readFileSync(paths.brief(project, unit.seq, attempt.n), "utf8");
    expect(brief).toContain("## ENV\n- MARKER=edited by fake agent (the text every fake edit starts with)\n");
    expect(brief).toContain("## ENVIRONMENT\nEnvironment dev, in the developer's words:\n- deps run in the cluster\n");
    expect(unit.state).toBe("judging");
    expect(attempt).toMatchObject({ state: "handed_off" });
  });

  it("blocks the unit when the agent hands off blocked", async () => {
    expect((await run("blocked")).unit.state).toBe("stuck");
  });

  it("writes a synthetic failure handoff when the agent ends without one", async () => {
    const { unit, attempt, paths } = await run("nohandoff");
    expect(unit.state).toBe("waiting");
    expect(attempt).toMatchObject({ state: "failed", failureMode: "unknown" });
    expect(readFileSync(paths.handoff(project, 1, 1), "utf8")).toContain("yagura synthetic failure handoff");
  });

  it("kills an agent that exceeds its timebox", async () => {
    const started = Date.now();
    const { unit, attempt } = await run("hang", 1);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(unit.state).toBe("stuck");
    expect(attempt.failureMode).toBe("timebox");
    expect(listAttempts(db, unit.id)).toHaveLength(1);
  });

  it("refuses to run a unit that is not building", async () => {
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    transitionUnit(db, unit.id, "stuck");
    await expect(runWorkerRound({ db, boot, adapters: { claude: fake }, cli }, unit.id)).rejects.toThrow(/is stuck, not building/);
    expect(existsSync(layout(boot).mirror("testbed" as RepoId))).toBe(false);
  });

  it("rejects an otherwise good attempt that skipped required skills, with a note for the retry", async () => {
    const { unit, attempt } = await run("noskills");
    expect(attempt.missingSkills).toEqual([
      "yagura:yagura-worker",
      "pstack:poteto-mode",
      "pstack:principle-prove-it-works",
      "pstack:principle-test-behavior-not-implementation",
    ]);
    expect(unit.state).toBe("stuck");
    expect(unit.notes[0]).toMatch(/skipped required skills \(yagura:yagura-worker, pstack:poteto-mode, /);
  });

  it("lets a skipped skill through when enforcement is switched off", async () => {
    const { setSetting } = await import("./config.js");
    setSetting(db, "global", "", "method.enforce_required_skills", false);
    expect((await run("noskills")).unit.state).toBe("judging");
  });

  it("stops a running agent on request and puts the unit back with the developer's note", async () => {
    const { stopAttempt } = await import("./agent.js");
    process.env.FAKE_MODE = "hang";
    const unit = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    const running = startRound(unit.id);
    let attempt = listAttempts(db, unit.id)[0];
    for (let i = 0; i < 50 && !attempt?.pid; i++) {
      await new Promise((r) => setTimeout(r, 50));
      attempt = listAttempts(db, unit.id)[0];
    }
    expect(stopAttempt(db, attempt!.id, "wrong approach; use the store")).toBe(true);
    const done = await running;
    expect(done.state).toBe("stopped");
    expect(getUnit(db, unit.id)).toMatchObject({ state: "waiting", notes: ["The developer stopped attempt 1: wrong approach; use the store"] });
  });

  describe("the account's usage limit", () => {
    const events = (type: string) =>
      (db.prepare("SELECT data_json FROM events WHERE type = ? ORDER BY id").all(type) as { data_json: string }[]).map((r) => JSON.parse(r.data_json));

    it("waits for the window to reset, resumes the same session, and does not spend a try", async () => {
      process.env.FAKE_LIMIT = "1";
      try {
        const started = Date.now();
        const { unit, attempt, paths } = await run("success");
        const [held] = events("harness.limited");
        expect(held).toMatchObject({ harness: "claude", reason: "You've hit your session limit · resets soon" });
        expect(Date.now()).toBeGreaterThanOrEqual(Math.min(Date.parse(held.until), started + 1000));
        expect(events("attempt.limited")).toEqual([{ until: held.until }]);
        expect(unit.state).toBe("judging");
        expect(listAttempts(db, unit.id)).toHaveLength(1);
        expect(attempt).toMatchObject({ state: "handed_off", handoffStatus: "done", limitedUntil: null, sessionId: "s1" });
        expect(attempt.skills).toContain("pstack:poteto-mode");
        expect(readFileSync(join(attempt.worktreePath!, "app/orders.py"), "utf8")).toContain("brief had GOAL: true");
        const log = readFileSync(paths.log(project, 1, 1), "utf8");
        expect(log.indexOf('"error":"rate_limit"')).toBeLessThan(log.lastIndexOf('"subtype":"init"'));
      } finally {
        delete process.env.FAKE_LIMIT;
      }
    });

    it("ends a waiting attempt as stopped when the operator stops it, without spending a try", async () => {
      const { stopAttempt } = await import("./agent.js");
      process.env.FAKE_LIMIT = "600";
      process.env.FAKE_MODE = "success";
      try {
        const unit = addUnit(db, {
          projectId: project,
          type: "work",
          repoId: "testbed" as RepoId,
          goal: "g",
          acceptance: ["a"],
          timeboxSeconds: 60,
          maxAttempts: 1,
        });
        const running = startRound(unit.id);
        let attempt = listAttempts(db, unit.id)[0];
        for (let i = 0; i < 100 && !attempt?.limitedUntil; i++) {
          await new Promise((r) => setTimeout(r, 50));
          attempt = listAttempts(db, unit.id)[0];
        }
        expect(Date.parse(attempt!.limitedUntil!)).toBeGreaterThan(Date.now() + 500_000);
        expect(stopAttempt(db, attempt!.id, "not today")).toBe(true);
        expect(await running).toMatchObject({ state: "stopped", limitedUntil: null });
        expect(getUnit(db, unit.id).state).toBe("waiting");
      } finally {
        delete process.env.FAKE_LIMIT;
      }
    });
  });

  describe("steering", () => {
    const start = (timeboxSeconds = 60) => {
      const bin = join(mkdtempSync(join(tmpdir(), "yagura-bin-")), "claude");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });
      setSetting(db, "global", "", "harness.claude.bin", bin);
      const unit = addUnit(db, {
        projectId: project,
        type: "work",
        repoId: "testbed" as RepoId,
        goal: "g",
        acceptance: ["a"],
        timeboxSeconds,
        maxAttempts: 1,
      });
      return { unit, running: startRound(unit.id, { db, boot, adapters: { claude: claudeAdapter }, cli }) };
    };
    const runningAttempt = async (unitId: number) => {
      let attempt = listAttempts(db, unitId as never)[0];
      for (let i = 0; i < 100 && !attempt?.pid; i++) {
        await new Promise((r) => setTimeout(r, 50));
        attempt = listAttempts(db, unitId as never)[0];
      }
      return attempt!;
    };

    it("hands a message to the running agent between steps, and it changes course in the same attempt", async () => {
      process.env.FAKE_MODE = "steer";
      const { unit, running } = start();
      const attempt = await runningAttempt(unit.id);
      addSteer(db, attempt.id, "use the existing store instead");
      const done = await running;
      expect(done).toMatchObject({ n: 1, state: "handed_off", handoffStatus: "done" });
      expect(readFileSync(join(done.worktreePath!, "app/orders.py"), "utf8")).toContain("# steered: use the existing store instead");
      const [steer] = listSteers(db, attempt.id);
      expect(steer).toMatchObject({ state: "delivered", body: "use the existing store instead" });
      const log = readFileSync(layout(boot).log(project, unit.seq, 1), "utf8").split("\n");
      expect(JSON.parse(log[steer!.logLine!]!)).toMatchObject({ isReplay: true, message: { content: [{ text: "use the existing store instead" }] } });
      expect(unitStory(db, boot, getUnit(db, unit.id)).entries.find((e) => e.actor === "person")).toMatchObject({
        who: "You told Worker A1",
        body: "use the existing store instead",
        status: { text: "read", tone: "pine" },
      });
    });

    it("closes the agent's input once it reports its result, so it exits instead of waiting out the timebox", async () => {
      process.env.FAKE_MODE = "success";
      const started = Date.now();
      const { running } = start(30);
      expect((await running).state).toBe("handed_off");
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it("marks a message the agent finished without reading as not delivered, keeping its handoff", async () => {
      process.env.FAKE_MODE = "success";
      process.env.FAKE_DELAY_MS = "2500";
      try {
        const { unit, running } = start();
        const attempt = await runningAttempt(unit.id);
        addSteer(db, attempt.id, "too late");
        expect(await running).toMatchObject({ state: "handed_off", handoffStatus: "done" });
        expect(listSteers(db, attempt.id)).toMatchObject([{ state: "undelivered", reason: "the agent finished before reading it" }]);
        expect(() => addSteer(db, attempt.id, "after the end")).toThrow(/not running/);
      } finally {
        delete process.env.FAKE_DELAY_MS;
      }
    });
  });

  describe("the repo's verification guide", () => {
    const worker = async (lines: string[]) => {
      const { acceptance, proof } = normalizeAcceptance(lines);
      process.env.FAKE_MODE = "success";
      const u = addUnit(db, {
        projectId: project,
        type: "work",
        repoId: "guided" as RepoId,
        goal: "Ship it",
        acceptance,
        proof,
        timeboxSeconds: 60,
        maxAttempts: 2,
      });
      const attempt = await startRound(u.id);
      return readFileSync(layout(boot).brief(project, u.seq, attempt.n), "utf8");
    };

    it("names the guide's pages and the page that proves each acceptance line", async () => {
      const guided = mkdtempSync(join(tmpdir(), "yagura-guided-"));
      const features = join(guided, ".claude/skills/verify-orders/features");
      mkdirSync(features, { recursive: true });
      writeFileSync(join(features, "orders-api.md"), "# Orders API\n\nFetch an order by id.\n");
      await git(["init", "--quiet", "-b", "main"], { cwd: guided });
      await commitAll(guided, "init", { name: "t", email: "t@t" });
      addRepo(db, { id: "guided", url: guided, defaultBranch: "main" });
      const brief = await worker(["order 42 is shipped (proof: orders-api)", "emails go out (proof: new shipping-email)"]);
      expect(brief).toContain("## VERIFY");
      expect(brief).toContain("- page orders-api: Fetch an order by id.");
      expect(brief).toContain("order 42 is shipped → page orders-api");
      expect(brief).toContain("emails go out → NEW page shipping-email");
      const unit = listUnits(db, project).at(-1)!;
      expect(unit.proof.map((p) => p && [p.pages[0], p.isNew])).toEqual([
        ["orders-api", false],
        ["shipping-email", true],
      ]);
    });

    it("says there is no guide when the repo has none", async () => {
      const bare = mkdtempSync(join(tmpdir(), "yagura-bare-"));
      writeFileSync(join(bare, "a.txt"), "a\n");
      await git(["init", "--quiet", "-b", "main"], { cwd: bare });
      await commitAll(bare, "init", { name: "t", email: "t@t" });
      addRepo(db, { id: "guided", url: bare, defaultBranch: "main" });
      expect(await worker(["it builds"])).toContain("This repo has no verification guide yet.");
    });
  });

  describe("project skills and reference repos", () => {
    const ctx = () => ({ db, boot, adapters: { claude: fake }, cli });
    const unitWith = (scaffold: boolean) => {
      const u = addUnit(db, {
        projectId: project,
        type: "work",
        repoId: "testbed" as RepoId,
        goal: "Build it",
        acceptance: ["it builds"],
        scaffold,
        timeboxSeconds: 60,
        maxAttempts: 2,
      });
      return u;
    };
    const runUnit = async (scaffold: boolean, skills: string) => {
      process.env.FAKE_MODE = "success";
      process.env.FAKE_SKILLS = skills;
      try {
        const u = unitWith(scaffold);
        const attempt = await startRound(u.id, ctx());
        return { unit: getUnit(db, u.id), attempt, brief: readFileSync(layout(boot).brief(project, u.seq, attempt.n), "utf8") };
      } finally {
        delete process.env.FAKE_SKILLS;
      }
    };

    it("names the project's work skills in METHOD and rejects work that skipped one", async () => {
      setSetting(db, "project", project, "skills.work", ["setup-thing"]);
      const skipped = await runUnit(false, "");
      expect(skipped.brief).toContain("Then load these project skills with the Skill tool before you change anything, and follow them: setup-thing.");
      expect(skipped.attempt).toMatchObject({ missingSkills: ["setup-thing"] });
      expect(skipped.unit.state).toBe("stuck");
      const loaded = await runUnit(false, "setup-thing");
      expect(loaded.attempt.missingSkills).toEqual([]);
      expect(loaded.unit.state).toBe("judging");
    });

    it("runs a scaffold unit with the scaffold skills instead of the work skills", async () => {
      setSetting(db, "project", project, "skills.work", ["setup-thing"]);
      setSetting(db, "project", project, "skills.scaffold", ["setup-gradle"]);
      const { unit, attempt, brief } = await runUnit(true, "setup-gradle");
      expect(brief).toContain("This is a scaffold unit: build the new project's skeleton the way the project skills below say, and nothing more.");
      expect(brief).toContain("follow them: setup-gradle.");
      expect(attempt.missingSkills).toEqual([]);
      expect(unit.state).toBe("judging");
    });

    it("gives the worker a read-only trunk checkout of each reference repo", async () => {
      const ref = mkdtempSync(join(tmpdir(), "yagura-ref-"));
      writeFileSync(join(ref, "build.gradle.kts"), "plugins {}\n");
      await git(["init", "--quiet", "-b", "main"], { cwd: ref });
      await commitAll(ref, "init", { name: "t", email: "t@t" });
      addRepo(db, { id: "billing", url: ref, defaultBranch: "main" });
      setSetting(db, "project", project, "project.reference_repos", ["billing"]);
      const { brief } = await runUnit(false, "");
      const line = /^- billing at (\S+) @ ([0-9a-f]{40})$/m.exec(brief)!;
      expect(readFileSync(join(line[1]!, "build.gradle.kts"), "utf8")).toBe("plugins {}\n");
      expect(line[2]).toBe(await git(["rev-parse", "HEAD"], { cwd: ref }));
    });
  });
});
