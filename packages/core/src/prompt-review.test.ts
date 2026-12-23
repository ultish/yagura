import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { BUNDLED_SKILLS_DIR, type Bootstrap } from "./config.js";
import { recordDisagreement } from "./disagreements.js";
import type { Attempt, ProjectId, RepoId, Role, UnitId } from "./domain.js";
import { Engine } from "./engine.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { layout } from "./paths.js";
import { promptHistory } from "./prompt-history.js";
import { acceptSuggestion, collectEvidence, getPromptReview, rejectSuggestion, requestPromptReview, reviewCli, runPromptReview } from "./prompt-review.js";
import { briefStanding, effectiveGuidance, getPromptText, HISTORY_ROLES, promptPlugin, setPromptText } from "./prompts.js";
import { putRecord } from "./records.js";
import { addProject, addRepo, addUnit, createAttempt, openStore, updateAttempt, type Db } from "./store.js";

const fixtures = (f: string) => fileURLToPath(new URL(`./harness/fixtures/${f}`, import.meta.url));
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fixtures("fake-agent.mjs"), ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;

let db: Db;
let boot: Bootstrap;
let ctx: RunContext;
const project = "p" as ProjectId;

beforeEach(() => {
  boot = { home: mkdtempSync(join(tmpdir(), "yagura-review-")), skillsDir: BUNDLED_SKILLS_DIR, bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "p", repos: ["r" as RepoId] });
});

afterEach(() => {
  delete process.env.FAKE_MODE;
  delete process.env.FAKE_REVIEW;
});

const work = (goal: string) =>
  addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal, acceptance: [`${goal} works`], timeboxSeconds: 60, maxAttempts: 2 });

function ran(unit: UnitId, role: Role, brief: string): Attempt {
  const attempt = createAttempt(db, unit, "claude", null);
  updateAttempt(db, attempt.id, { role, state: "handed_off", startedAt: new Date().toISOString() as Attempt["startedAt"] });
  const seq = (db.prepare("SELECT seq FROM units WHERE id = ?").get(unit) as { seq: number }).seq;
  const path = layout(boot).brief(project, seq, attempt.n);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, brief);
  db.prepare("UPDATE attempts SET cost_usd = 12.3456, tokens_in = 987654, tokens_out = 876543 WHERE id = ?").run(attempt.id);
  return attempt;
}

function judged(unit: UnitId, verdict: "approve" | "changes", finding = "a.ts:1 wrong"): Attempt {
  const attempt = ran(unit, "judge", "judge brief");
  putRecord(db, attempt.id, "judge", "", {
    verdict,
    runs: verdict === "approve" ? [1] : [],
    findings: verdict === "changes" ? [finding] : [],
    stalePages: [],
    question: null,
    afterCi: false,
  });
  return attempt;
}

// U1 is sent back, U2 goes through first time, U3 is disagreed with.
function history() {
  const sent = work("greet");
  ran(sent.id, "worker", "BRIEF FOR GREET");
  judged(sent.id, "changes", "app:1 the greeting has no full stop");
  const clean = work("wave");
  ran(clean.id, "worker", "brief");
  judged(clean.id, "approve");
  const disagreed = work("bow");
  const worker = ran(disagreed.id, "worker", "brief");
  recordDisagreement(db, { unitId: disagreed.id, ref: `a${worker.id}:chose:0`, about: "the bow", reason: "too deep", action: "note" }, () => true);
  return { sent, clean, disagreed };
}

// A running review the test records into itself, as its agent would.
function open() {
  history();
  const review = requestPromptReview(db, project);
  const read = Object.fromEntries(HISTORY_ROLES.map((r) => [r, effectiveGuidance(db, boot, r, project).sha]));
  db.prepare("UPDATE prompt_reviews SET state = 'running', token = 'tok', units_json = '[1,3]', guidance_json = ? WHERE id = ?").run(
    JSON.stringify(read),
    review.id,
  );
  const env = { YAGURA_HOME: boot.home, YAGURA_REVIEW: String(review.id), YAGURA_REVIEW_TOKEN: "tok" };
  return { id: review.id, record: (...argv: string[]) => reviewCli(argv, env) };
}

const view = (id: number) => getPromptReview(db, boot, id);
const notes = (role: "worker" | "judge") => getPromptText(db, "project", project, role, "notes");

describe("what a prompt review reads", () => {
  it("takes the units that were sent back or needed fixing, with their briefs and no token or cost figures", () => {
    history();
    const evidence = collectEvidence(db, boot, project);
    expect(evidence.units.map((u) => u.seq)).toEqual([1, 3]);
    const first = evidence.files.get("units/U1.md")!;
    expect(first).toContain("app:1 the greeting has no full stop");
    expect(first).toContain("greet works");
    expect(evidence.files.get("briefs/u1.1.md")).toBe("BRIEF FOR GREET");
    expect(evidence.files.get("units/U3.md")).toContain("too deep");
    expect(evidence.files.get("current/worker-guidance.md")).toBe(effectiveGuidance(db, boot, "worker", project).text);
    expect([...evidence.files.values()].join("\n")).not.toMatch(/12\.34|987654|876543|cost|token/i);
  });

  it("holds the guidance and notes the project lead had when it planned the unit, as they were then", () => {
    setPromptText(db, boot, "project", project, "planner", "guidance", "Plan as it was.");
    setPromptText(db, boot, "project", project, "planner", "notes", "Planner note as it was.");
    const planning = addUnit(db, { projectId: project, type: "plan", repoId: null, goal: "plan", acceptance: [], timeboxSeconds: 60, maxAttempts: 1 });
    const planner = ran(planning.id, "planner", "PLAN BRIEF");
    briefStanding(db, project, "planner", planner.id);
    promptPlugin(db, boot, project, { attemptId: planner.id, role: "planner" });
    const drain = db.prepare("INSERT INTO drains (project_id, planner_attempt_id, started_at) VALUES (?, ?, '')").run(project, planner.id);
    const { sent } = history();
    db.prepare("UPDATE units SET created_by_drain_id = ? WHERE id = ?").run(drain.lastInsertRowid, sent.id);
    setPromptText(db, boot, "project", project, "planner", "guidance", "Plan as it is now.");
    setPromptText(db, boot, "project", project, "planner", "notes", "Planner note as it is now.");

    const { files } = collectEvidence(db, boot, project);
    const unit = [...files].find(([, text]) => text.includes("greet works"))![1];
    const about = /project lead.*?(?=\n\n## )/s.exec(unit)![0];
    const got = (label: string) => files.get(new RegExp(`${label} it got: (\\S+)`).exec(about)![1]!);
    expect(got("guidance")).toBe("Plan as it was.\n");
    expect(got("notes")).toBe("Planner note as it was.\n");
  });
});

describe("running a prompt review", () => {
  it("runs the configured harness with no overrides or notes and shows suggestions that change nothing", async () => {
    history();
    process.env.FAKE_MODE = "engine";
    const asked = requestPromptReview(db, project);
    expect(view(asked.id).state).toBe("queued");
    await new Engine(ctx, { projectId: project, tickMs: 50 }).runUntilIdle();
    const done = view(asked.id);
    expect(done.state).toBe("done");
    expect(done.units).toEqual([1, 3]);
    expect(done.findings).toEqual([{ cause: "environment", units: [3], text: "the test command was never set up" }]);
    expect(done.suggestions).toEqual([
      expect.objectContaining({
        role: "worker",
        kind: "notes",
        units: [1],
        why: "the worker was not told greetings end with a full stop",
        before: "",
        after: "End every greeting with a full stop.\n",
        state: "open",
        replacesDefault: false,
      }),
    ]);
    expect(notes("worker")).toBeNull();
    expect(getPromptText(db, "project", project, "worker", "guidance")).toBeNull();
  }, 60_000);

  it("marks a replacement stale when the guidance was edited after the reviewer read it, before it suggested", async () => {
    history();
    process.env.FAKE_MODE = "engine";
    process.env.FAKE_REVIEW = "replace";
    const editing: HarnessAdapter = {
      ...fake,
      command: (run) => {
        setPromptText(db, boot, "project", project, "judge", "guidance", "Mine.");
        return fake.command(run);
      },
    };
    const asked = requestPromptReview(db, project);
    await runPromptReview({ ...ctx, adapters: { claude: editing } }, asked.id);
    const s = view(asked.id).suggestions[0]!;
    expect(s).toMatchObject({ kind: "guidance", role: "judge", stale: true });
    expect(() => acceptSuggestion(db, boot, s.id)).toThrow(/changed/);
    expect(getPromptText(db, "project", project, "judge", "guidance")).toBe("Mine.\n");
  }, 60_000);

  it("can end with no suggestions and says why", async () => {
    history();
    process.env.FAKE_MODE = "engine";
    process.env.FAKE_REVIEW = "none";
    const asked = requestPromptReview(db, project);
    await runPromptReview(ctx, asked.id);
    const done = view(asked.id);
    expect([done.state, done.suggestions, done.summary]).toEqual(["done", [], "Every rejection was a correct catch."]);
    expect(done.findings).toEqual([{ cause: "correct-catch", units: [1], text: "the judge was right" }]);
  }, 60_000);

  it("fails, and says so, when its agent ends without a summary", async () => {
    history();
    process.env.FAKE_MODE = "engine";
    process.env.FAKE_REVIEW = "silent";
    const asked = requestPromptReview(db, project);
    await runPromptReview(ctx, asked.id);
    expect(view(asked.id).state).toBe("failed");
    expect(view(asked.id).error).toMatch(/without/);
  }, 60_000);

  it("starts no agent when nothing was sent back or needed fixing", async () => {
    const asked = requestPromptReview(db, project);
    await runPromptReview({ ...ctx, adapters: {} }, asked.id);
    expect(view(asked.id).state).toBe("done");
    expect(view(asked.id).summary).toBe("No unit in this project was sent back or needed fixing, so there is nothing to review.");
  });

  it("refuses a second review while one is waiting", () => {
    requestPromptReview(db, project);
    expect(() => requestPromptReview(db, project)).toThrow(/already/);
  });
});

describe("recording suggestions", () => {
  it("refuses causes that are not prompt problems, unknown units, long notes and a wrong token", async () => {
    const { id, record } = open();
    const suggest = (...more: string[]) => record("suggest", "--role", "worker", "--why", "w", ...more);
    expect((await suggest("--cause", "environment", "--unit", "U1", "--note", "n")).output).toMatch(/review finding/);
    expect((await suggest("--cause", "judge", "--unit", "U2", "--note", "n")).output).toMatch(/U2/);
    expect((await suggest("--cause", "judge", "--note", "n")).code).toBe(1);
    expect((await suggest("--cause", "judge", "--unit", "U1", "--note", "x".repeat(801))).output).toMatch(/short/);
    expect((await reviewCli(["done", "--summary", "s"], { YAGURA_HOME: boot.home, YAGURA_REVIEW: String(id), YAGURA_REVIEW_TOKEN: "no" })).code).toBe(2);
    expect(view(id).suggestions).toEqual([]);
  });
});

describe("deciding a suggestion", () => {
  const noted = async () => {
    setPromptText(db, boot, "project", project, "worker", "notes", "Use tabs.");
    const { id, record } = open();
    await record("suggest", "--role", "worker", "--cause", "worker-lacked-information", "--unit", "U1", "--why", "w", "--note", "End with a full stop.");
    return { id, suggestion: view(id).suggestions[0]!.id };
  };

  it("accept appends the addition to the project's notes as a new version", async () => {
    const { id, suggestion } = await noted();
    expect(notes("worker")).toBe("Use tabs.\n");
    acceptSuggestion(db, boot, suggestion);
    expect(notes("worker")).toBe("Use tabs.\nEnd with a full stop.\n");
    const versions = promptHistory(db, boot, project, "worker").notes;
    expect(versions.map((v) => [v.text, v.current])).toEqual([
      [null, false],
      ["", false],
      ["Use tabs.\n", false],
      ["Use tabs.\nEnd with a full stop.\n", true],
    ]);
    expect(view(id).suggestions[0]).toMatchObject({ state: "accepted", before: "Use tabs.\n", after: "Use tabs.\nEnd with a full stop.\n" });
    expect(() => acceptSuggestion(db, boot, suggestion)).toThrow(/already accepted/);
  });

  it("an edited accept applies the developer's words instead", async () => {
    const { id, suggestion } = await noted();
    acceptSuggestion(db, boot, suggestion, "Greetings end with a period.");
    expect(notes("worker")).toBe("Use tabs.\nGreetings end with a period.\n");
    expect(view(id).suggestions[0]).toMatchObject({ state: "accepted", text: "Greetings end with a period." });
  });

  it.each([
    ["accepted", (id: number) => acceptSuggestion(db, boot, id), "Use tabs.\nEnd with a full stop.\n"],
    ["accepted", (id: number) => acceptSuggestion(db, boot, id, "My words."), "Use tabs.\nMy words.\n"],
    ["rejected", (id: number) => rejectSuggestion(db, boot, id), "Use tabs.\n"],
  ])("a suggestion recorded again after it was %s stays as the developer left it", async (state, decide, after) => {
    setPromptText(db, boot, "project", project, "worker", "notes", "Use tabs.");
    const { id, record } = open();
    const suggest = () =>
      record("suggest", "--role", "worker", "--cause", "worker-lacked-information", "--unit", "U1", "--why", "w", "--note", "End with a full stop.");
    await suggest();
    decide(view(id).suggestions[0]!.id);
    const decided = view(id).suggestions;
    expect((await suggest()).code).toBe(0);
    expect(view(id).suggestions).toEqual(decided);
    expect(decided.map((s) => s.state)).toEqual([state]);
    expect(notes("worker")).toBe(after);
  });

  it("reject changes nothing and cannot be accepted afterwards", async () => {
    const { id, suggestion } = await noted();
    rejectSuggestion(db, boot, suggestion);
    expect(notes("worker")).toBe("Use tabs.\n");
    expect(view(id).suggestions[0]!.state).toBe("rejected");
    expect(() => acceptSuggestion(db, boot, suggestion)).toThrow(/already rejected/);
  });

  it("a guidance replacement says it cuts the project off from default updates, and is refused once the guidance changed under it", async () => {
    const { id, record } = open();
    const file = join(boot.home, "judge.md");
    writeFileSync(file, "Judge only what acceptance says.\n");
    await record("suggest", "--role", "judge", "--cause", "judge", "--unit", "U1", "--why", "w", "--guidance-file", file);
    const s = view(id).suggestions[0]!;
    expect(s).toMatchObject({ kind: "guidance", replacesDefault: true, stale: false, after: "Judge only what acceptance says.\n" });
    expect(s.before).toBe(effectiveGuidance(db, boot, "judge", project).text);
    expect(getPromptText(db, "project", project, "judge", "guidance")).toBeNull();

    setPromptText(db, boot, "project", project, "judge", "guidance", "Mine.");
    expect(view(id).suggestions[0]!.stale).toBe(true);
    expect(() => acceptSuggestion(db, boot, s.id)).toThrow(/changed/);
    expect(getPromptText(db, "project", project, "judge", "guidance")).toBe("Mine.\n");
    expect(() => acceptSuggestion(db, boot, s.id, "My edit.", s.before)).toThrow(/changed/);
    expect(getPromptText(db, "project", project, "judge", "guidance")).toBe("Mine.\n");

    acceptSuggestion(db, boot, s.id, "Mine, and only acceptance.", view(id).suggestions[0]!.before);
    expect(effectiveGuidance(db, boot, "judge", project)).toMatchObject({ source: "project", text: "Mine, and only acceptance.\n" });
    expect(promptHistory(db, boot, project, "judge").guidance.find((v) => v.current)?.text).toBe("Mine, and only acceptance.\n");
    expect(existsSync(file) && readFileSync(file, "utf8")).toBe("Judge only what acceptance says.\n");
  });
});
