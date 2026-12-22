import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAgentSession, type SessionRecorder } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import { claudeAdapter } from "./harness/claude.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { layout } from "./paths.js";
import { openStore } from "./store.js";

const NOISE = "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\nbash: no job control in this shell\n";
const crashing: HarnessAdapter = {
  id: "claude",
  canResume: false,
  command: (run) => ({
    argv: [
      "/bin/sh",
      "-c",
      `printf '${NOISE}' >&2; printf 'stdin was: ' >&2; cat >&2; echo >&2; echo "flag: $1" >&2; echo 'Fatal error: e.toLowerCase is not a function' >&2; exit 1`,
      "sh",
      "a b",
    ],
    stdin: run.prompt,
  }),
  parse: () => [],
};
const recorder: SessionRecorder = {
  env: { YAGURA_ROLE: "planner", YAGURA_EVIDENCE_TOKEN: "t0ken" },
  started: () => {},
  session: () => {},
  usage: () => {},
  cost: () => {},
  finished: () => [],
};

describe("runAgentSession", () => {
  it("keeps a session's whole stderr and a command that starts it again, and leaves shell noise out of the tail it reports", async () => {
    const root = mkdtempSync(join(tmpdir(), "yagura-session-"));
    const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
    const ctx = { db: openStore(layout(boot).db), boot, adapters: {}, cli: [] };
    const logPath = join(root, "logs", "u1.1.jsonl");
    const result = await runAgentSession(ctx, {
      recorder,
      adapter: crashing,
      run: { prompt: "the brief", bin: null, model: null, permissionMode: "bypassPermissions", pluginDirs: [], addDirs: [], extraArgs: [] },
      cwd: root,
      env: { DEPLOY_TOKEN: "s3cret" },
      timeboxSeconds: 30,
      logPath,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderrTail).not.toMatch(/job control|terminal process group/);
    expect(result.stderrTail).toMatch(/Fatal error: e\.toLowerCase is not a function/);
    const stderr = readFileSync(join(root, "logs", "u1.1.stderr"), "utf8");
    expect(stderr.startsWith(NOISE)).toBe(true);
    expect(stderr).toMatch(/stdin was: the brief\nflag: a b\nFatal error/);

    const cmd = readFileSync(join(root, "logs", "u1.1.cmd"), "utf8");
    expect(cmd).toMatch(/also set, values not kept: DEPLOY_TOKEN YAGURA_EVIDENCE_TOKEN/);
    expect(cmd).not.toMatch(/s3cret|t0ken/);
    expect(cmd).toMatch(/YAGURA_ROLE='planner'/);
    const again = spawnSync("/bin/sh", [join(root, "logs", "u1.1.cmd")], { encoding: "utf8" });
    expect(again.status).toBe(1);
    expect(again.stderr).toBe(stderr);
  });

  it("starts a claude session with subagent nesting capped at one level, whatever the daemon's own environment says", async () => {
    const root = mkdtempSync(join(tmpdir(), "yagura-session-"));
    const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
    const ctx = { db: openStore(layout(boot).db), boot, adapters: {}, cli: [] };
    const bin = join(root, "claude");
    writeFileSync(bin, '#!/bin/sh\nhead -n1 >/dev/null\necho "depth=$CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH" >&2\nexit 1\n');
    chmodSync(bin, 0o755);
    setSetting(ctx.db, "global", "", "harness.claude.bin", bin);
    const before = process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH;
    process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = "5";
    try {
      await runAgentSession(ctx, {
        recorder,
        adapter: claudeAdapter,
        run: { prompt: "the brief", bin: null, model: null, permissionMode: "bypassPermissions", pluginDirs: [], addDirs: [], extraArgs: [] },
        cwd: root,
        env: {},
        timeboxSeconds: 30,
        logPath: join(root, "logs", "u2.1.jsonl"),
      });
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH;
      else process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = before;
    }
    expect(readFileSync(join(root, "logs", "u2.1.stderr"), "utf8")).toBe("depth=1\n");
  });

  describe("PSTACK_DISABLE_WORKTREES", () => {
    const seen = async (role: string, daemonValue: string | undefined) => {
      const root = mkdtempSync(join(tmpdir(), "yagura-session-"));
      const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
      const ctx = { db: openStore(layout(boot).db), boot, adapters: {}, cli: [] };
      const bin = join(root, "claude");
      writeFileSync(
        bin,
        '#!/bin/sh\nhead -n1 >/dev/null\nenv | grep -c "^PSTACK_DISABLE_WORKTREES=" >&2\necho "value=$PSTACK_DISABLE_WORKTREES" >&2\nexit 1\n',
      );
      chmodSync(bin, 0o755);
      setSetting(ctx.db, "global", "", "harness.claude.bin", bin);
      const before = process.env.PSTACK_DISABLE_WORKTREES;
      if (daemonValue === undefined) delete process.env.PSTACK_DISABLE_WORKTREES;
      else process.env.PSTACK_DISABLE_WORKTREES = daemonValue;
      try {
        await runAgentSession(ctx, {
          recorder: { ...recorder, env: { ...recorder.env, YAGURA_ROLE: role } },
          adapter: claudeAdapter,
          run: { prompt: "the brief", bin: null, model: null, permissionMode: "bypassPermissions", pluginDirs: [], addDirs: [], extraArgs: [] },
          cwd: root,
          env: {},
          timeboxSeconds: 30,
          logPath: join(root, "logs", "u3.1.jsonl"),
        });
      } finally {
        if (before === undefined) delete process.env.PSTACK_DISABLE_WORKTREES;
        else process.env.PSTACK_DISABLE_WORKTREES = before;
      }
      return readFileSync(join(root, "logs", "u3.1.stderr"), "utf8");
    };

    it.each(["worker", "judge", "lead", "planner", "watchman", "doctor"])("is 1, once, in a %s session", async (role) => {
      expect(await seen(role, undefined)).toBe("1\nvalue=1\n");
    });

    it("keeps a value the developer set in the daemon's environment, once", async () => {
      expect(await seen("worker", "0")).toBe("1\nvalue=0\n");
    });
  });
});

const fixture = (name: string) => fileURLToPath(new URL(`./harness/fixtures/${name}`, import.meta.url));

async function replay(script: string, over: Partial<SessionRecorder> = {}) {
  const root = mkdtempSync(join(tmpdir(), "yagura-session-"));
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  const ctx = { db: openStore(layout(boot).db), boot, adapters: {}, cli: [] };
  const bin = join(root, "claude");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  setSetting(ctx.db, "global", "", "harness.claude.bin", bin);
  const stored = { contextPeak: 0, tokensOut: 0 };
  const logPath = join(root, "logs", "u1.1.jsonl");
  await runAgentSession(ctx, {
    recorder: { ...recorder, usage: (contextPeak, tokensOut) => Object.assign(stored, { contextPeak, tokensOut }), ...over },
    adapter: claudeAdapter,
    run: { prompt: "the brief", bin: null, model: null, permissionMode: "bypassPermissions", pluginDirs: [], addDirs: [], extraArgs: [] },
    cwd: root,
    env: {},
    timeboxSeconds: 30,
    logPath,
  });
  const lines = (path: string) => readFileSync(path, "utf8").split("\n").slice(0, -1);
  return { stored, log: lines(logPath).map((l) => JSON.parse(l)), times: lines(join(root, "logs", "u1.1.times")) };
}

// The capture holds two requests: 2 + 7744 + 9597 = 17343 and 2 + 2234 + 17341 = 19577. Its result line adds them up to 36920.
describe("context size from a claude log", () => {
  it.each([
    ["an endpoint that reports usage on assistant lines", "claude-partial.jsonl"],
    ["an endpoint that reports zero input on assistant lines", "claude-partial-zero-input.derived.jsonl"],
  ])("stores the largest single request for %s, and sums output tokens once", async (_, name) => {
    const { stored, log, times } = await replay(`head -n1 >/dev/null\ncat '${fixture(name)}'`);
    expect(stored).toEqual({ contextPeak: 19577, tokensOut: 20 });
    expect(log.filter((l) => l.type === "stream_event").map((l) => l.event.type)).toEqual(["message_delta", "message_delta"]);
    expect(log.map((l) => l.type).filter((t) => t !== "stream_event")).toEqual([
      "system",
      "system",
      "assistant",
      "rate_limit_event",
      "user",
      "system",
      "assistant",
      "result",
    ]);
    expect(times).toHaveLength(log.length);
  });

  it("keeps the last request's context size when no line before the result reports input usage", async () => {
    const zeroed = `sed -e '/"type":"stream_event"/d' '${fixture("claude-partial-zero-input.derived.jsonl")}'`;
    const { stored } = await replay(`head -n1 >/dev/null\n${zeroed}`);
    expect(stored).toEqual({ contextPeak: 19577, tokensOut: 20 });
  });

  it("does not lower the stored size when a later request reports no input usage", async () => {
    const usage = (n: number, out: number) => JSON.stringify({ type: "assistant", message: { content: [], usage: { input_tokens: n, output_tokens: out } } });
    const { stored } = await replay(`head -n1 >/dev/null\necho '${usage(40000, 5)}'\necho '${usage(0, 7)}'`);
    expect(stored).toEqual({ contextPeak: 40000, tokensOut: 12 });
  });

  it("points a delivered steering message at its line in the stored log, not in the harness's output", async () => {
    const delta = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "x" } } });
    const echo = JSON.stringify({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: "look left" }] } });
    const done = JSON.stringify({ type: "result", result: "ok" });
    const delivered: number[] = [];
    let waiting = [{ id: 7, body: "look left" }];
    const { log } = await replay(
      `head -n1 >/dev/null\necho '{"type":"system","subtype":"status"}'\nhead -n1 >/dev/null\necho '${delta}'\necho '${delta}'\necho '${echo}'\necho '${done}'`,
      {
        steers: {
          pending: () => waiting,
          sent: () => (waiting = []),
          delivered: (_, line) => delivered.push(line),
          undelivered: () => {},
        },
      },
    );
    expect(delivered).toEqual([1]);
    expect(log.map((l) => l.type)).toEqual(["system", "user", "result"]);
  });
});
