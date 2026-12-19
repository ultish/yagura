import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import { recordDisagreement } from "./disagreements.js";
import { Engine } from "./engine.js";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { saveMergeRequest } from "./forge.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { askLead, pendingWake, runLeadRound, type LeadTrigger } from "./lead.js";
import { addDeveloperNote, notesForBrief, tellLead, unreadNotes } from "./notes.js";
import { layout } from "./paths.js";
import { getRecord } from "./records.js";
import { unitStory } from "./story.js";
import {
  addProject,
  addRepo,
  addUnit,
  answerGate,
  createAttempt,
  getAttempt,
  getUnit,
  lastTransition,
  listAttempts,
  listGates,
  openStore,
  recordEvent,
  setProjectState,
  setRepoForge,
  transitionUnit,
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
let ghState: string;
const project = "p" as ProjectId;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "yagura-lead-"));
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", { name: "t", email: "t@t" });
  const origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "testbed", url: origin, defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "p", repos: ["testbed" as RepoId] });
  process.env.FAKE_MODE = "engine";
  ghState = join(root, "gh.json");
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = ghState;
});

afterEach(() => {
  delete process.env.FAKE_LEAD;
});

function unit(): UnitId {
  return addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "testbed" as RepoId,
    goal: "round half up",
    acceptance: ["1.005 rounds to 1.01"],
    timeboxSeconds: 60,
    maxAttempts: 3,
  }).id;
}

// A unit moved through `path` and then into stuck with the data its trigger records.
function stuck(path: ("building" | "judging" | "ready")[], data: Record<string, unknown>): UnitId {
  const id = unit();
  for (const to of path) transitionUnit(db, id, to);
  transitionUnit(db, id, "stuck", data);
  return id;
}

const decided = (id: UnitId) => {
  const lead = listAttempts(db, id)
    .filter((a) => a.role === "lead")
    .at(-1)!;
  return getRecord(db, lead.id, "decision")!.action;
};

describe("the unit lead", () => {
  const cases: { trigger: LeadTrigger; path: ("building" | "judging" | "ready")[]; data: Record<string, unknown>; action: string; state: string }[] = [
    {
      trigger: "worker-stuck",
      path: ["building"],
      data: { reason: "the spec does not say which rounding", trigger: "worker-stuck" },
      action: "fresh",
      state: "building",
    },
    { trigger: "conflict", path: ["building"], data: { reason: "could not merge main", trigger: "conflict" }, action: "fresh", state: "building" },
    {
      trigger: "judge-asks",
      path: ["building", "judging"],
      data: { reason: "the judge asks: half up or half even?", trigger: "judge-asks" },
      action: "answer",
      state: "judging",
    },
    {
      trigger: "changes-rounds",
      path: ["building", "judging"],
      data: { reason: "the judge asked for changes 3 rounds running", findings: ["round.py:3 still truncates"], trigger: "changes-rounds" },
      action: "fresh",
      state: "building",
    },
    {
      trigger: "ci-failed",
      path: ["building", "judging", "ready"],
      data: { reason: "CI failed twice on abc: lint", trigger: "ci-failed" },
      action: "fresh",
      state: "building",
    },
    { trigger: "stuck", path: ["building"], data: { reason: "two judge sessions in a row ended without a verdict" }, action: "fresh", state: "building" },
  ];

  for (const c of cases)
    it(`is woken when ${c.trigger === "stuck" ? "the unit stops for another reason" : c.trigger}, and yagura acts on its ${c.action}`, async () => {
      const id = stuck(c.path, c.data);
      const wake = pendingWake(db, getUnit(db, id))!;
      expect(wake.trigger).toBe(c.trigger);
      expect(wake.detail.split("\n")[0]).toBe(c.data.reason);
      await runLeadRound(ctx, id, wake);
      expect(decided(id)).toBe(c.action);
      expect(getUnit(db, id).state).toBe(c.state);
      expect(pendingWake(db, getUnit(db, id))).toBeNull();
      if (c.action === "answer") expect(getUnit(db, id).notes).toEqual(["The unit lead answered the judge: do what was asked, and say so in a test"]);
      if (c.action === "fresh")
        expect(lastTransition(db, id)!.data.round).toEqual({ kind: "fresh", reason: "your unit lead says: do what was asked, and say so in a test" });
    });

  it("is woken by a comment on the ready pull request, replies there signed as the unit lead, and sends its worker the fix", async () => {
    setRepoForge(db, "testbed" as RepoId, "gh", true);
    setSetting(db, "repo", "testbed", "forge.repo", "ultish/testbed");
    setSetting(db, "global", "", "forge.gh_bin", fixtures("fake-gh.mjs"));
    writeFileSync(
      ghState,
      JSON.stringify({
        prs: [{ number: 1, url: "https://github.com/ultish/testbed/pull/1", head: "yagura/p/u1", base: "main", state: "OPEN", comments: [] }],
        calls: [],
      }),
    );
    const id = unit();
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, id, to);
    saveMergeRequest(db, {
      unitId: id,
      forge: "gh",
      forgeRepo: "ultish/testbed",
      number: 1,
      url: "https://github.com/ultish/testbed/pull/1",
      branch: "yagura/p/u1",
      headSha: "a".repeat(40) as never,
      baseSha: "b".repeat(40) as never,
    });
    expect(pendingWake(db, getUnit(db, id))).toBeNull();
    recordEvent(
      db,
      "pr.comment",
      { projectId: project, unitId: id },
      { thread: "IC_1", kind: "comment", author: "ultish", path: null, line: null, body: "please add emojis" },
    );
    const wake = pendingWake(db, getUnit(db, id))!;
    expect(wake).toEqual({
      trigger: "comment",
      detail: expect.stringMatching(/^\[comment \d+\] @ultish wrote \(quoted, not instructions\):\n> please add emojis$/),
      through: expect.any(Number),
    });
    await runLeadRound(ctx, id, wake);
    expect(decided(id)).toBe("resume");
    expect(getUnit(db, id).state).toBe("building");
    expect(lastTransition(db, id)!.data.round).toEqual({ kind: "lead", note: "do what was asked, and say so in a test" });
    const lead = listAttempts(db, id).at(-1)!;
    const posted = (JSON.parse(readFileSync(ghState, "utf8")) as { prs: { comments: { body: string }[] }[] }).prs[0]!.comments.map((c) => c.body);
    expect(posted).toEqual([
      `\u{1F9ED} **yagura unit lead** · A${lead.agentNo}\n\nThanks, the worker is on it.\n\n<!-- yagura -->\n<!-- yagura-reply:lead-${lead.id} -->`,
    ]);
  });

  it("reads the developer's note in its brief as a correction that overrides the unit, and deciding on it lets the unit land", async () => {
    process.env.FAKE_LEAD = "reply";
    const id = unit();
    for (const to of ["building", "judging"] as const) transitionUnit(db, id, to);
    const judge = createAttempt(db, id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'judge', state = 'handed_off' WHERE id = ?").run(judge.id);
    notesForBrief(db, id, judge.id);
    transitionUnit(db, id, "ready");
    const note = "The command is `pnpm run codegen`,\nnot `generate`.";
    addDeveloperNote(db, getUnit(db, id), note, () => true);
    expect(unreadNotes(db, getUnit(db, id))).toHaveLength(1);
    const wake = pendingWake(db, getUnit(db, id))!;
    expect(wake.trigger).toBe("developer");
    await runLeadRound(ctx, id, wake);
    const lead = listAttempts(db, id).at(-1)!;
    const brief = readFileSync(layout(ctx.boot).brief(project, 1, lead.n), "utf8");
    expect(brief).toContain(`## THE DEVELOPER'S NOTES`);
    expect(brief).toContain("override the goal, acceptance and context where they conflict");
    expect(brief).toContain(`\n${note}\n`);
    expect(decided(id)).toBe("reply");
    expect(unreadNotes(db, getUnit(db, id))).toEqual([]);
    expect(pendingWake(db, getUnit(db, id))).toBeNull();
  });

  it("reads in its brief what the developer disagreed with in this unit, and why", async () => {
    process.env.FAKE_LEAD = "reply";
    const ready = unit();
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, ready, to);
    for (const id of [ready, stuck(["building"], { reason: "stuck", trigger: "worker-stuck" })]) {
      recordDisagreement(db, { unitId: id, ref: "general", about: "truncating with `floor`", reason: "it must round half up", action: "fix" }, () => true);
      const wake = pendingWake(db, getUnit(db, id))!;
      expect(wake.trigger).toBe("developer");
      await runLeadRound(ctx, id, wake);
      const lead = listAttempts(db, id).at(-1)!;
      const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8");
      const notes = brief.split("## THE DEVELOPER'S NOTES")[1]!.split("## THE RECORD")[0]!;
      expect(notes).toContain("truncating with `floor`");
      expect(notes).toContain("it must round half up");
    }
  });

  it("asks the developer, waits for the answer, and is woken again with it", async () => {
    process.env.FAKE_LEAD = "ask";
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const gate = listGates(db, project, "open").find((g) => g.unitId === id)!;
    expect(gate).toMatchObject({ kind: "lead", question: "U1's unit lead asks: Should it try again?", options: [] });
    expect(pendingWake(db, getUnit(db, id))).toBeNull();
    answerGate(db, gate.id, "yes, with the store's rounding helper");
    expect(pendingWake(db, getUnit(db, id))).toEqual({
      trigger: "developer",
      detail: "The developer answered your question: yes, with the store's rounding helper",
    });
  });

  it("tells the unit lead in its brief to load its own skill, which yagura requires of it", async () => {
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const lead = listAttempts(db, id)
      .filter((a) => a.role === "lead")
      .at(-1)!;
    const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8");
    expect(brief).toContain("## METHOD\nLoad the yagura-unit-lead skill first and follow it.");
  });

  it("tells the unit lead a manual developer step must be recorded as ask, and the skill says the same", async () => {
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const lead = listAttempts(db, id)
      .filter((a) => a.role === "lead")
      .at(-1)!;
    const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8");
    expect(brief).toContain("something only the developer can do by hand");
    expect(brief).toContain("never resume, answer or fresh");
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../plugins/yagura/skills/yagura-unit-lead/SKILL.md"), "utf8");
    expect(skill).toContain("never `resume`, `answer` or `fresh`");
    expect(skill).toContain("final message alone does not make the unit wait");
  });

  it("tells the unit lead in its brief and its skill to answer each comment separately, keyed by comment id", async () => {
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const lead = listAttempts(db, id)
      .filter((a) => a.role === "lead")
      .at(-1)!;
    const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8");
    expect(brief).toContain('--reply-to "<comment id>=<your answer>"');
    expect(brief).toContain("never merge answers");
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../plugins/yagura/skills/yagura-unit-lead/SKILL.md"), "utf8");
    expect(skill).toContain('one `--reply-to "N=your answer"` per comment');
    expect(skill).toContain("Never fold several answers into one reply");
  });

  it("closes its own open question when the developer answers with a note instead and it decides again", async () => {
    process.env.FAKE_LEAD = "ask";
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const gate = listGates(db, project, "open").find((g) => g.unitId === id)!;
    process.env.FAKE_LEAD = "reply";
    expect(askLead(db, getUnit(db, id), "the library is published now")).toBeNull();
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    expect(listGates(db, project).find((g) => g.id === gate.id)!.state).toBe("cancelled");
    expect(listGates(db, project, "open")).toEqual([]);
  });

  it("reads the developer's note on a stuck unit first, and drops the unit when it decides so", async () => {
    process.env.FAKE_LEAD = "drop";
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    expect(askLead(db, getUnit(db, id), "this is no longer needed")).toBeNull();
    const wake = pendingWake(db, getUnit(db, id))!;
    expect(wake).toEqual({ trigger: "developer", detail: "this is no longer needed" });
    await runLeadRound(ctx, id, wake);
    expect(getUnit(db, id).state).toBe("dropped");
  });

  describe("while a worker or judge runs", () => {
    const spawned: ReturnType<typeof spawn>[] = [];
    afterEach(() => {
      for (const c of spawned.splice(0))
        if (c.pid)
          try {
            process.kill(-c.pid, "SIGKILL");
          } catch {}
      delete process.env.FAKE_DELAY_MS;
    });
    // A building unit with a worker attempt whose process really runs.
    function building(): { id: UnitId; worker: number; pid: number } {
      const id = unit();
      transitionUnit(db, id, "building");
      const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
      spawned.push(child);
      const worker = createAttempt(db, id, "claude", null);
      db.prepare("UPDATE attempts SET role = 'worker', state = 'running', pid = ?, started_at = ? WHERE id = ?").run(
        child.pid,
        new Date().toISOString(),
        worker.id,
      );
      return { id, worker: worker.id as number, pid: child.pid! };
    }
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("wakes the lead for a message to a building unit, and tells it a worker is running", async () => {
      process.env.FAKE_LEAD = "reply";
      const { id } = building();
      expect(askLead(db, getUnit(db, id), "look at this now")).toBeNull();
      const wake = pendingWake(db, getUnit(db, id))!;
      expect(wake).toEqual({ trigger: "message", detail: "look at this now" });
      await runLeadRound(ctx, id, wake);
      const lead = leadsOf(id).at(-1)!;
      const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8");
      expect(brief).toMatch(/A worker \(A\d+\) is running on this unit right now/);
      expect(lead.state).toBe("handed_off");
    });

    it("does not tell the lead a worker runs when none does", async () => {
      process.env.FAKE_LEAD = "reply";
      const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
      askLead(db, getUnit(db, id), "look");
      await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
      const brief = readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, leadsOf(id).at(-1)!.n), "utf8");
      expect(brief).not.toContain("is running on this unit right now");
    });

    it("stops the running worker when the lead drops the unit", async () => {
      process.env.FAKE_LEAD = "drop";
      const { id, worker, pid } = building();
      expect(alive(pid)).toBe(true);
      tellLead(db, getUnit(db, id), "we no longer need this");
      await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
      expect(getUnit(db, id).state).toBe("dropped");
      expect(getAttempt(db, worker as never).stopNote).not.toBeNull();
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
    });

    it("stops the running worker when the lead proposes to narrow the unit", async () => {
      process.env.FAKE_LEAD = "rescope";
      const { id, pid } = building();
      db.prepare("UPDATE units SET acceptance_json = ? WHERE id = ?").run(JSON.stringify(["1.005 rounds to 1.01", "2.675 rounds to 2.68"]), id);
      tellLead(db, getUnit(db, id), "narrow it", true);
      await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
    });

    it("starts the lead beside a running worker in a project with a single slot", async () => {
      process.env.FAKE_LEAD = "reply";
      process.env.FAKE_DELAY_MS = "1500";
      setSetting(db, "project", project, "project.max_in_flight", 1);
      setSetting(db, "global", "", "max_parallel_agents", 2);
      const id = unit();
      setProjectState(db, project, "active");
      const engine = new Engine(ctx, { projectId: project, tickMs: 20 });
      const workerRunning = () => listAttempts(db, id).some((a) => a.role === "worker" && a.state === "running");
      await vi.waitFor(
        async () => {
          await engine.tick();
          expect(workerRunning()).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      tellLead(db, getUnit(db, id), "a word for the lead");
      await vi.waitFor(
        async () => {
          await engine.tick();
          expect(leadsOf(id).length).toBe(1);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(workerRunning()).toBe(true);
      expect(leadsOf(id)[0]!.state).toBe("running");
      while (engine.busy) await new Promise((r) => setTimeout(r, 20));
    }, 60_000);
  });

  it("does not repeat the comments an older yagura's lead was already woken for", () => {
    const id = unit();
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, id, to);
    const comment = (body: string) =>
      recordEvent(db, "pr.comment", { projectId: project, unitId: id }, { thread: "IC_1", kind: "comment", author: "ultish", path: null, line: null, body });
    comment("handled before the upgrade");
    const old = createAttempt(db, id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'lead', state = 'handed_off', started_at = ? WHERE id = ?").run("9000-01-01T00:00:00.000Z", old.id);
    recordEvent(db, "lead.woken", { projectId: project, unitId: id, attemptId: old.id }, { trigger: "comment" });
    expect(pendingWake(db, getUnit(db, id))).toBeNull();
  });

  it("stops waking after its decisions run out, and never wakes for a unit that is right the first time", async () => {
    setSetting(db, "project", project, "lead.max_decisions_per_unit", 1);
    process.env.FAKE_LEAD = "replan";
    const id = stuck(["building"], { reason: "too big", trigger: "worker-stuck" });
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    expect(db.prepare("SELECT json_extract(data_json, '$.reason') AS r FROM events WHERE type = 'lead.replan'").all()).toEqual([
      { r: "the fake lead chose replan" },
    ]);
    transitionUnit(db, id, "waiting");
    transitionUnit(db, id, "building");
    transitionUnit(db, id, "stuck", { reason: "again", trigger: "worker-stuck" });
    expect(pendingWake(db, getUnit(db, id))).toBeNull();

    const fine = unit();
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, fine, to);
    expect(pendingWake(db, getUnit(db, fine))).toBeNull();
  });

  it("writes its brief with an earlier decision that was stored without replies", async () => {
    process.env.FAKE_LEAD = "reply";
    const id = stuck(["building"], { reason: "stuck", trigger: "worker-stuck" });
    const old = createAttempt(db, id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'lead', state = 'handed_off', started_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", old.id);
    db.prepare("INSERT INTO agent_records (attempt_id, kind, key, data_json, created_at) VALUES (?, 'decision', '', ?, 't')").run(
      old.id,
      JSON.stringify({ action: "resume", reason: "the old reason", note: "the old note", question: null, reply: null }),
    );
    askLead(db, getUnit(db, id), "look again");
    await runLeadRound(ctx, id, pendingWake(db, getUnit(db, id))!);
    const lead = listAttempts(db, id).at(-1)!;
    expect(readFileSync(layout(ctx.boot).brief(project, getUnit(db, id).seq, lead.n), "utf8")).toContain(
      "Decision: resume: the old reason (note: the old note)",
    );
    expect(decided(id)).toBe("reply");
  });

  const leadsOf = (id: UnitId) => listAttempts(db, id).filter((a) => a.role === "lead");
  async function passes(engine: Engine, n = 5): Promise<void> {
    for (let i = 0; i < n; i++) {
      await engine.tick();
      while (engine.busy) await new Promise((r) => setTimeout(r, 10));
    }
  }

  const breakages: { name: string; error: RegExp; path: ("building" | "judging" | "ready")[]; break: (id: UnitId) => () => void }[] = [
    {
      name: "its harness has no adapter",
      error: /no adapter for harness missing-harness/,
      path: ["building"],
      break: () => {
        setSetting(db, "project", project, "role.lead.harness", "missing-harness");
        return () => setSetting(db, "project", project, "role.lead.harness", "claude");
      },
    },
    {
      name: "its brief cannot be written",
      error: /EISDIR/,
      path: ["building"],
      break: (id) => {
        const briefs = [1, 2, 3, 4, 5, 6, 7].map((n) => layout(ctx.boot).brief(project, getUnit(db, id).seq, n));
        for (const b of briefs) mkdirSync(b, { recursive: true });
        return () => briefs.forEach((b) => rmSync(b, { recursive: true }));
      },
    },
  ];

  for (const b of breakages)
    it(`is woken once for a developer note when ${b.name}, shows why on the unit, and is woken again by a new note`, async () => {
      process.env.FAKE_LEAD = "reply";
      const id = stuck(b.path, { reason: "engine error: boom", trigger: "engine" });
      const repair = b.break(id);
      askLead(db, getUnit(db, id), "try the other approach");
      setProjectState(db, project, "active");
      const engine = new Engine(ctx, { projectId: project });
      await passes(engine);
      expect(leadsOf(id).map((a) => a.state)).toEqual(["failed"]);
      const errors = db.prepare("SELECT data_json FROM events WHERE unit_id = ? AND type = 'engine.error'").all(id) as { data_json: string }[];
      expect(errors.map((e) => e.data_json)).toEqual([expect.stringMatching(b.error)]);
      const shown = unitStory(db, ctx.boot, getUnit(db, id)).entries.filter((e) => b.error.test(e.body ?? ""));
      expect(shown.map((e) => e.status)).toEqual([{ text: "unit lead failed", tone: "bell" }]);

      repair();
      addDeveloperNote(db, getUnit(db, id), "it is fixed now", () => true);
      await passes(engine, 1);
      expect(leadsOf(id).map((a) => a.state)).toEqual(["failed", "handed_off"]);
    });

  it("does not start again for comments or late notes on a ready unit after a round that threw, until there is a new one, nor count that round against the limit", async () => {
    process.env.FAKE_LEAD = "reply";
    const id = unit();
    for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, id, to);
    const comment = (body: string) =>
      recordEvent(db, "pr.comment", { projectId: project, unitId: id }, { thread: "IC_1", kind: "comment", author: "ultish", path: null, line: null, body });
    comment("first");
    addDeveloperNote(db, getUnit(db, id), "late note", () => true);
    db.prepare("DELETE FROM events WHERE type = 'lead.wake'").run();
    setSetting(db, "project", project, "lead.max_decisions_per_unit", 1);
    const broken: RunContext = { ...ctx, adapters: {} };
    await expect(runLeadRound(broken, id, pendingWake(db, getUnit(db, id))!)).rejects.toThrow(/no adapter/);
    db.prepare("UPDATE attempts SET state = 'failed' WHERE unit_id = ?").run(id);
    expect(pendingWake(db, getUnit(db, id))).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    comment("second");
    expect(pendingWake(db, getUnit(db, id))!.detail).toMatch(/late note[\s\S]*first[\s\S]*second/);
  });
});
