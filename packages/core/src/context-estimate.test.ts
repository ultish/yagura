import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { attemptRecorder, runAgentSession, type SessionRecorder } from "./agent.js";
import type { Bootstrap } from "./config.js";
import type { ProjectId, RepoId } from "./domain.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { layout } from "./paths.js";
import { chooseResume } from "./resume.js";
import { addProject, addRepo, addUnit, createAttempt, getAttempt, listAttempts, openStore, updateAttempt, type Db } from "./store.js";
import { createThread, addMessage } from "./threads.js";
import { beginTurn, currentSession, getTurn, turnRecorder } from "./turns.js";

const project = "p" as ProjectId;
let root: string;
let boot: Bootstrap;
let db: Db;
let runs = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yagura-ctx-"));
  boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "r", url: "file:///r", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "pred", repos: ["r" as RepoId] });
});

const zero = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 };
const init = { type: "system", subtype: "init", session_id: "s1", model: "m", plugins: [] };
const says = (block: object, usage: object = zero, parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { content: [block], usage },
});
const text = (chars: number) => ({ type: "text", text: "a".repeat(chars) });
const call = (chars: number) => ({ type: "tool_use", id: "t1", name: "Bash", input: { command: "c".repeat(chars) } });
const returns = (chars: number, parent: string | null = null) => ({
  type: "user",
  parent_tool_use_id: parent,
  message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "r".repeat(chars) }] },
});
const done = { type: "result", result: "ok" };

// Replays a session log as the harness would print it, and reports every context value the recorder was given.
async function replay(recorder: SessionRecorder, lines: (object | string)[], prompt: string, resume?: string) {
  const log = join(root, `replay-${++runs}.jsonl`);
  writeFileSync(log, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  const adapter: HarnessAdapter = {
    id: "claude",
    canResume: true,
    command: (run) => ({ argv: ["/bin/sh", "-c", `cat >/dev/null; cat '${log}'`], stdin: run.prompt }),
    parse: parseClaudeLine,
  };
  const seen: number[] = [];
  await runAgentSession(
    { db, boot, adapters: {}, cli: [] },
    {
      recorder: { ...recorder, usage: (peak, out, estimated) => (seen.push(peak), recorder.usage(peak, out, estimated)) },
      adapter,
      run: { prompt, resume, bin: null, model: null, permissionMode: "bypassPermissions", pluginDirs: [], addDirs: [], extraArgs: [] },
      cwd: root,
      env: {},
      timeboxSeconds: 30,
      logPath: join(root, `session-${runs}.jsonl`),
    },
  );
  return seen;
}

const newUnit = () =>
  addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
function worker(unit = newUnit()) {
  const attempt = createAttempt(db, unit.id, "claude", null);
  return { unit, attempt, recorder: attemptRecorder(db, { attempt, unit, projectId: project, role: "worker" }) };
}

const transcript = () =>
  readFileSync(fileURLToPath(new URL("./harness/fixtures/claude-basic.jsonl", import.meta.url)), "utf8")
    .trim()
    .split("\n");
const zeroed = () => transcript().map((l) => l.replace(/"(input_tokens|cache_creation_input_tokens|cache_read_input_tokens)":\d+/g, '"$1":0'));

describe("context size of a session", () => {
  it("is estimated from the prompt, replies, tool calls and results when the log reports no input usage", async () => {
    const { attempt, recorder } = worker();
    const seen = await replay(recorder, [init, says(text(4000)), says(call(4000)), returns(8000), says(text(400)), done], "p".repeat(4000));

    // About four characters to a token: 8k characters, then 12k, then 20.4k.
    expect(seen[0]).toBe(2000);
    expect(seen[1]).toBeGreaterThanOrEqual(3000);
    expect(seen[1]).toBeLessThan(3020);
    expect(seen.at(-1)! - seen[1]!).toBe(2100);
    expect(getAttempt(db, attempt.id)).toMatchObject({ contextPeak: seen.at(-1), contextEstimated: true });
  });

  it("leaves out what a subagent says and reads", async () => {
    const { attempt, recorder } = worker();
    await replay(recorder, [init, says(text(4000)), says(text(40_000), zero, "task1"), returns(40_000, "task1"), done], "p".repeat(4000));
    expect(getAttempt(db, attempt.id).contextPeak).toBe(2000);
  });

  it("counts a tool result that is the last thing in the log", async () => {
    const { attempt, recorder } = worker();
    await replay(recorder, [init, says(text(4000)), returns(4000)], "p".repeat(4000));
    expect(getAttempt(db, attempt.id).contextPeak).toBe(3000);
  });

  it("does not count an image's bytes as text", async () => {
    const { attempt, recorder } = worker();
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(400_000) } };
    await replay(recorder, [init, says(text(400)), { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [image] }] } }], "");
    expect(getAttempt(db, attempt.id).contextPeak).toBeLessThan(200);
  });

  it("is the reported peak, unchanged and unmarked, when the log reports input usage", async () => {
    const { attempt, recorder } = worker();
    const seen = await replay(recorder, transcript(), "p".repeat(400_000));
    expect(getAttempt(db, attempt.id)).toMatchObject({ contextPeak: 23_507, contextEstimated: false });
    expect(Math.max(...seen)).toBe(23_507);
  });

  it("is estimated for a real transcript whose usage is all zero", async () => {
    const { attempt, recorder } = worker();
    await replay(recorder, zeroed(), "p".repeat(4000));
    const a = getAttempt(db, attempt.id);
    expect(a.contextEstimated).toBe(true);
    expect(a.contextPeak).toBeGreaterThan(1000);
    expect(a.contextPeak).toBeLessThan(1200);
  });

  it("carries the earlier round's text into a resumed worker, and the resume limit acts on it", async () => {
    const first = worker();
    await replay(first.recorder, [init, says(text(400_000)), done], "p".repeat(100_000));
    updateAttempt(db, first.attempt.id, { state: "handed_off", worktreePath: "/wt", branch: "b", baseSha: "abc" as never });
    const limit = { enabled: true, canResume: true, maxContext: 0.6 };
    expect(chooseResume(listAttempts(db, first.unit.id), limit).fresh).toBe("attempt 1 peaked at ≈63% of its context window");

    const second = worker(first.unit);
    await replay(second.recorder, [init, says(text(4000)), done], "p".repeat(4000), "s1");
    expect(getAttempt(db, second.attempt.id).contextPeak).toBe(127_000);
  });

  it("is stored on a watchman turn and grows across the turns of one session", async () => {
    const thread = createThread(db, { title: "t" });
    const turn = () => {
      const message = addMessage(db, { threadId: thread.id, role: "human", body: "hi" });
      const id = beginTurn(db, thread.id, message.id, join(root, "turn.jsonl"));
      return { id, recorder: turnRecorder(db, { id, threadId: thread.id, messageId: message.id }) };
    };
    const one = turn();
    await replay(one.recorder, [init, says(text(4000)), done], "p".repeat(4000));
    expect(getTurn(db, one.id)).toMatchObject({ contextPeak: 2000, contextEstimated: true });
    const two = turn();
    await replay(two.recorder, [init, says(text(2000)), done], "p".repeat(2000), "s1");
    expect(getTurn(db, two.id)).toMatchObject({ contextPeak: 3000, contextEstimated: true });
    expect(currentSession(db, thread.id)).toMatchObject({ lastContextPeak: 3000, lastContextEstimated: true });
  });

  it("reads a database made before estimates as reported", () => {
    const { attempt } = worker();
    for (const t of ["attempts", "watchman_turns", "doctor_runs"]) db.exec(`ALTER TABLE ${t} DROP COLUMN context_estimated`);
    db.prepare("UPDATE schema_version SET version = 9").run();
    db.close();
    db = openStore(layout(boot).db);
    expect(getAttempt(db, attempt.id).contextEstimated).toBe(false);
  });
});
