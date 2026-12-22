import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgentSession, type RunContext } from "./agent.js";
import { setSetting } from "./config.js";
import { setDebug } from "./debug.js";
import { claudeAdapter } from "./harness/claude.js";
import { layout } from "./paths.js";
import { openStore, type Db } from "./store.js";
import { addMessage, createThread } from "./threads.js";
import { beginTurn } from "./turns.js";
import { queueMessage, runWatchmanTurn } from "./watchman.js";

let root: string;
let db: Db;
let ctx: RunContext;
let lines: string[];
let thread: number;
const API_KEY = "sk-test-0123456789";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yagura-debug-"));
  const boot = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: claudeAdapter }, cli: [] };
  thread = createThread(db, { title: "t", autonomy: "propose" }).id;
  lines = [];
  setDebug((l) => lines.push(l));
  process.env.ANTHROPIC_API_KEY = API_KEY;
});
afterEach(() => {
  setDebug(null);
  delete process.env.ANTHROPIC_API_KEY;
});

function harness(script: string): string {
  const bin = join(root, "claude");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  setSetting(db, "global", "", "harness.claude.bin", bin);
  return bin;
}
const all = () => lines.join("\n");

describe("a watchman turn under debug logging", () => {
  it("traces a harness that writes to stderr and exits non-zero, without the message, brief or secrets", async () => {
    const bin = harness(
      `head -n1 >&2\necho "connect ECONNREFUSED 10.0.0.1:443" >&2\necho "key $ANTHROPIC_API_KEY" >&2\nprintf 'y%.0s' $(seq 600) >&2\necho >&2\nexit 3`,
    );
    const out = await runWatchmanTurn(ctx, thread, "zebra-secret-message");

    expect(out.problem).toContain("exit 3");
    const log = layout(ctx.boot).turnLog(thread, out.human.id);
    expect(all()).toContain(`watchman thread ${thread}: message ${out.human.id} starting: harness claude, binary ${bin}`);
    expect(all()).toContain("new session");
    expect(all()).toMatch(new RegExp(`agent process started, pid \\d+; log ${log}`));
    expect(all()).toContain("stderr: connect ECONNREFUSED 10.0.0.1:443");
    expect(all()).toMatch(/exited with code 3 after/);
    expect(all()).toMatch(new RegExp(`turn failed.*exit 3.*log ${log}`));
    expect(all()).not.toContain("zebra-secret-message");
    expect(all()).not.toContain("yagura watchman brief");
    expect(all()).not.toContain(API_KEY);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(600);
    expect(all()).not.toContain("y".repeat(300));
  });

  it("names a harness binary that is not there", async () => {
    setSetting(db, "global", "", "harness.claude.bin", join(root, "no-such-claude"));
    await runWatchmanTurn(ctx, thread, "hi");
    expect(all()).toMatch(/could not run .*no-such-claude.*ENOENT/);
    expect(all()).not.toMatch(/process started/);
  });

  it("says a turn timed out, and which signal ended it", async () => {
    harness("exec sleep 30");
    setSetting(db, "global", "", "timebox.watchman_seconds", 1);
    await runWatchmanTurn(ctx, thread, "hi");
    expect(all()).toMatch(/timed out after 1 s.*SIGTERM/);
    expect(all()).toMatch(/killed by signal SIGTERM/);
    expect(all()).toMatch(/turn failed.*ran out of time/);
  });

  it("says when the first output came and what an error result said", async () => {
    harness(
      `echo '{"type":"system","subtype":"init","session_id":"s1","model":"m","plugins":[]}'\necho '{"type":"result","is_error":true,"result":"API Error: Connection error."}'`,
    );
    await runWatchmanTurn(ctx, thread, "hi");
    expect(all()).toMatch(/first output after/);
    expect(all()).toContain("error result: API Error: Connection error.");
  });

  it("says a usage limit refused the session", async () => {
    harness(`echo '{"type":"assistant","error":"rate_limit","message":{"content":[]},"api_error_params":{"rate_limit_info":{"resetsAt":1900000000}}}'\nexit 1`);
    await runWatchmanTurn(ctx, thread, "hi");
    expect(all()).toMatch(/usage limit refused.*2030-03-17T17:46:40/);
  });

  it("logs rejected records, the retry, and the second rejection", async () => {
    const fake = fileURLToPath(new URL("./harness/fixtures/fake-agent.mjs", import.meta.url));
    harness(`exec "${process.execPath}" "${fake}" "$@"`);
    const out = await runWatchmanTurn(ctx, thread, "typo twice");
    expect(out.problem).not.toBeNull();
    expect(all()).toMatch(/records rejected.*retrying; log .*\.retry\.jsonl/);
    expect(all()).toMatch(/records rejected again/);
  });

  it("logs a message queued behind a running turn, naming the turn", () => {
    const first = addMessage(db, { threadId: thread, role: "human", body: "first" });
    const turn = beginTurn(db, thread, first.id, "/logs/turn.jsonl");
    const m = queueMessage(db, thread, "zebra-secret-message");
    expect(all()).toContain(`message ${m.id} queued: turn ${turn} (message ${first.id}`);
    expect(all()).toContain("/logs/turn.jsonl");
    expect(all()).not.toContain("zebra-secret-message");
  });

  it("says why a turn did not start on a busy thread", async () => {
    const first = addMessage(db, { threadId: thread, role: "human", body: "first" });
    const turn = beginTurn(db, thread, first.id, "/logs/turn.jsonl");
    await expect(runWatchmanTurn(ctx, thread, "hi")).rejects.toThrow("already waiting");
    expect(all()).toContain(`not started: turn ${turn} (message ${first.id}`);
  });

  const replies = (block: string) => {
    const file = join(root, "reply.jsonl");
    const result = "the reply\n```yagura\n" + block + "\n```";
    writeFileSync(
      file,
      `${JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "m", plugins: [] })}\n${JSON.stringify({ type: "result", is_error: false, result })}\n`,
    );
    harness(`cat "${file}"`);
  };

  it.each([
    [
      "a long block that is not JSON",
      `{"questions": ["${"zebrasecret ".repeat(20)}", zebrasecret], "title": "${"zebrasecret ".repeat(20)}"}`,
      /not valid JSON/,
    ],
    ["a short block that is not JSON", "zebrasecret", /not valid JSON/],
    ["an unknown key", `{"zebrasecret": 1}`, /does not match the schema/],
    ["a bad value", `{"decisions": [{"text": "a", "supersedes": "zebrasecret"}]}`, /does not match the schema \(decisions: /],
  ])("says why records were rejected without quoting the reply: %s", async (_name, block, why) => {
    replies(block);
    const out = await runWatchmanTurn(ctx, thread, "hi");
    expect(out.problem).not.toBeNull();
    expect(all()).toMatch(new RegExp(`records rejected: the yagura block .*retrying`));
    expect(all()).toMatch(why);
    expect(all()).toMatch(/records rejected again/);
    expect(all()).not.toMatch(/zebra|stions/);
  });

  it("does not quote the reply when the retry ends in a question to the developer", async () => {
    const file = join(root, "retry.jsonl");
    const proposal = { summary: "s", amend: [{ project: "zebrasecret", units: [{ key: "k", repo: "r", title: "t", goal: "g", acceptance: ["a"] }] }] };
    const reply = (block: string) =>
      `${JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "m", plugins: [] })}\n${JSON.stringify({ type: "result", is_error: false, result: "the reply\n```yagura\n" + block + "\n```" })}\n`;
    writeFileSync(`${file}.1`, reply("not json"));
    writeFileSync(`${file}.2`, reply(JSON.stringify({ proposal })));
    harness(`if [ -e "${file}.seen" ]; then cat "${file}.2"; else touch "${file}.seen"; cat "${file}.1"; fi`);
    const out = await runWatchmanTurn(ctx, thread, "hi");
    expect(out.reply?.body).toMatch(/Which project should I use/);
    expect(all()).toMatch(/records rejected again: the proposal needs an answer from the developer/);
    expect(all()).not.toContain("zebrasecret");
  });

  it("masks environment values the harness repeats on stderr, whatever their names", async () => {
    const inherited = {
      DATABASE_URL: "postgres://app:hunter2pass@db.internal/yagura",
      ANTHROPIC_CUSTOM_HEADERS: "x-gateway: gw-header-value-123",
      PROXY_AUTH: "Basic dXNlcjpwYXNz",
    };
    const before = { ...process.env };
    Object.assign(process.env, inherited);
    try {
      const bin = harness(
        [
          'echo "db $DATABASE_URL" >&2',
          'echo "password hunter2pass rejected" >&2',
          'echo "sent $ANTHROPIC_CUSTOM_HEADERS" >&2',
          'echo "header gw-header-value-123" >&2',
          'echo "auth dXNlcjpwYXNz" >&2',
          'echo "session $SESSION_THING adapter $ADAPTER_THING" >&2',
          "exit 3",
        ].join("\n"),
      );
      await runAgentSession(ctx, {
        recorder: { env: { YAGURA_ROLE: "worker", YAGURA_ATTEMPT: "7" }, started() {}, session() {}, usage() {}, cost() {}, finished: () => [] },
        adapter: { ...claudeAdapter, env: { ADAPTER_THING: "from-the-adapter" } },
        run: { prompt: "p", bin, model: "", permissionMode: "dontAsk", pluginDirs: [], addDirs: [], extraArgs: [] },
        cwd: root,
        env: { SESSION_THING: "from-the-session" },
        timeboxSeconds: 30,
        logPath: join(root, "worker.jsonl"),
      });
    } finally {
      for (const k of Object.keys(inherited)) if (before[k] === undefined) delete process.env[k];
    }
    expect(all()).toContain("stderr: db ***");
    expect(all()).toContain("stderr: session *** adapter ***");
    for (const secret of ["hunter2pass", "gw-header-value-123", "dXNlcjpwYXNz", "from-the-session", "from-the-adapter"]) expect(all()).not.toContain(secret);
  });
});
