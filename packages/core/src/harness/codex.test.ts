import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgentSession, type SessionRecorder } from "../agent.js";
import { setSetting } from "../config.js";
import type { ProjectId } from "../domain.js";
import { activeHold, holdHarness } from "../limits.js";
import { openStore } from "../store.js";
import type { HarnessAdapter } from "./adapter.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { parseHarnessLogLine } from "./log.js";
import { harnessPolicy, preferredHarness } from "./policy.js";

function harness(id: string, events: unknown[], received: Parameters<HarnessAdapter["command"]>[0][]): HarnessAdapter {
  return {
    id,
    canResume: true,
    parse: claudeAdapter.parse,
    command(run) {
      received.push(run);
      const lines = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      return { argv: [process.execPath, "-e", "process.stdout.write(process.argv[1])", lines], stdin: run.prompt };
    },
  };
}

const result = (text: string, isError = false) => ({ type: "result", result: text, is_error: isError });

describe("Codex CLI", () => {
  it("lets worker and judge commands use Yagura's Git and evidence context", () => {
    const run = {
      prompt: "brief",
      bin: null,
      model: null,
      permissionMode: "",
      pluginDirs: [],
      addDirs: [],
      extraArgs: [],
      home: "/tmp/yagura.test",
      shellEnv: ["YAGURA_ATTEMPT", "YAGURA_EVIDENCE_TOKEN"],
    };
    for (const role of ["worker", "judge"]) {
      const { argv } = codexAdapter.command({ ...run, role });
      expect(argv).toContain('permissions.yagura-project-agent.filesystem={"/tmp/yagura.test"="write",":workspace_roots"={".git"="write"}}');
      expect(argv.find((arg) => arg.startsWith("shell_environment_policy.include_only="))).toContain('"YAGURA_EVIDENCE_TOKEN"');
    }
    expect(codexAdapter.command({ ...run, role: "planner" }).argv.join(" ")).not.toContain('".git"="write"');
  });

  it("keeps the last message within its own turn and only rejects a terminal usage limit", () => {
    const parse = codexAdapter.createParser!();
    const events = [
      { type: "thread.started", thread_id: "thread" },
      { type: "error", message: "429 while reconnecting" },
      { type: "item.completed", item: { id: "1", type: "agent_message", text: "Report" } },
      { type: "turn.completed", usage: { input_tokens: 1200, output_tokens: 4 } },
    ].flatMap((e) => parse(JSON.stringify(e)));
    expect(events.filter((e) => e.kind !== "ignored")).toEqual([
      { kind: "session", sessionId: "thread", model: null, plugins: {} },
      { kind: "text", text: "Report", parentId: null },
      { kind: "usage", outputTokens: 4, contextTokens: 0 },
      { kind: "final", text: "Report", isError: false, stopReason: null, costUsd: null },
    ]);
    const fail = codexAdapter.createParser!();
    expect(fail(JSON.stringify({ type: "turn.failed", error: { message: "usage_limit_reached" } }))[0]).toMatchObject({
      kind: "limit",
      status: "rejected",
    });
  });
});

describe("Codex usage limit reset time", () => {
  afterEach(() => vi.useRealTimers());

  const resetsAt = (when: string) => {
    vi.useFakeTimers({ now: new Date(2026, 11, 22, 8, 30), toFake: ["Date"] });
    const message = `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or ${when}`;
    const [limit] = codexAdapter.createParser!()(JSON.stringify({ type: "turn.failed", error: { message } }));
    return limit?.kind === "limit" ? limit.resetsAt : undefined;
  };

  it.each([
    ["a date", "try again at Dec 27th, 2026 8:58 AM.", new Date(2026, 11, 27, 8, 59)],
    ["a date just after midnight", "try again at Jan 1st, 2027 12:09 AM.", new Date(2027, 0, 1, 0, 10)],
    ["a time later today", "try again at 1:58 PM.", new Date(2026, 11, 22, 13, 59)],
    ["a time just after noon", "try again at 12:09 PM.", new Date(2026, 11, 22, 12, 10)],
    ["a time that has passed, as today's and not tomorrow's", "try again at 8:20 AM.", new Date(2026, 11, 22, 8, 21)],
  ])("waits out the minute named by %s", (_, when, expected) => {
    expect(resetsAt(when)).toBe(expected.toISOString());
  });

  it.each(["try again later.", "try again at Foo 27th, 2026 8:58 AM."])("leaves the reset unknown for %s", (when) => {
    expect(resetsAt(when)).toBeNull();
  });
});

describe("a hold on a harness that works again", () => {
  const run = async (events: unknown[], opts: { before?: boolean; during?: boolean }) => {
    const db = openStore(":memory:");
    const root = mkdtempSync(join(tmpdir(), "yagura-hold-"));
    const hold = (hours: number) => holdHarness(db, "claude", new Date(Date.now() + hours * 3_600_000).toISOString(), "weekly limit");
    if (opts.before) hold(1);
    const recorder: SessionRecorder = {
      env: { YAGURA_ROLE: "lead" },
      started: () => {
        if (opts.during) hold(2);
      },
      session: () => {},
      usage: () => {},
      cost: () => {},
      finished: () => [],
    };
    const adapter = harness("claude", events, []);
    await runAgentSession(
      { db, boot: { home: root, skillsDir: root, bind: "", port: 0, tokenFile: "", auth: true }, adapters: { claude: adapter }, cli: [] },
      {
        recorder,
        adapter,
        run: { prompt: "brief", bin: null, model: null, permissionMode: "", pluginDirs: [], addDirs: [], extraArgs: [] },
        cwd: root,
        env: {},
        timeboxSeconds: 30,
        logPath: join(root, "session.jsonl"),
      },
    );
    return activeHold(db, "claude");
  };

  it("ends when a session started under it succeeds", async () => {
    expect(await run([result("done")], { before: true })).toBeNull();
  });

  it("stays when that session fails", async () => {
    expect(await run([result("broken", true)], { before: true })).not.toBeNull();
  });

  it("stays when another session was refused after this one started", async () => {
    expect(await run([result("done")], { during: true })).not.toBeNull();
    expect(await run([result("done")], { before: true, during: true })).not.toBeNull();
  });
});

describe("project harness fallback", () => {
  it("inherits global order, overrides it per project, and honors a one-entry list", () => {
    const db = openStore(":memory:");
    const projectId = "p" as ProjectId;
    setSetting(db, "global", "", "role.worker.harness", "third");
    expect(harnessPolicy(db, "worker", {}).ids).toEqual(["third"]);
    setSetting(db, "global", "", "harness.order", ["claude", "codex", "third"]);
    setSetting(db, "project", projectId, "harness.order", ["third"]);
    expect(harnessPolicy(db, "worker", {}).ids).toEqual(["claude", "codex", "third"]);
    expect(preferredHarness(db, harnessPolicy(db, "worker", { projectId }))).toBe("third");
    expect(harnessPolicy(db, "worker", { projectId }).ids).toEqual(["third"]);
    expect(() => setSetting(db, "project", projectId, "harness.order", [])).toThrow();
    expect(() => setSetting(db, "project", projectId, "harness.order", ["third", "third"])).toThrow();
  });

  it("switches on quota, then context exhaustion, using a full brief and no foreign model or session", async () => {
    const db = openStore(":memory:");
    const home = mkdtempSync(join(tmpdir(), "yagura-harness-"));
    setSetting(db, "global", "", "harness.order", ["claude", "codex", "third"]);
    const runs: Parameters<HarnessAdapter["command"]>[0][] = [];
    const claude = harness(
      "claude",
      [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() / 1000 + 300 } }, result("Account usage limit", true)],
      runs,
    );
    const codex = harness("codex", [result("This model's context window has been exceeded", true)], runs);
    const third = harness("third", [result("Done")], runs);
    const switches: string[] = [];
    const recorder: SessionRecorder = {
      env: {},
      switched: (id) => switches.push(id),
      started() {},
      session() {},
      usage() {},
      cost() {},
      finished: () => [],
    };
    const logPath = join(home, "run.jsonl");
    const run = await runAgentSession(
      { db, boot: { home, skillsDir: home, bind: "", port: 0, tokenFile: "", auth: true }, adapters: { claude, codex, third }, cli: [] },
      {
        recorder,
        adapter: claude,
        policy: harnessPolicy(db, "worker", {}),
        freshPrompt: () => "Full brief",
        run: {
          prompt: "Resume brief",
          resume: "first-session",
          model: "primary-model",
          bin: null,
          pluginDirs: [],
          addDirs: [],
          extraArgs: [],
          permissionMode: "",
        },
        cwd: home,
        env: {},
        timeboxSeconds: 5,
        logPath,
      },
    );
    expect(run.final?.text).toBe("Done");
    expect(switches).toEqual(["codex", "third"]);
    expect(runs[0]).toMatchObject({ resume: "first-session", model: "primary-model" });
    for (const backup of runs.slice(1)) {
      expect(backup.prompt).toContain("Full brief");
      expect(backup.resume).toBeUndefined();
      expect(backup.model).toBeNull();
    }
    expect(activeHold(db, "claude")).not.toBeNull();
    expect(activeHold(db, "codex")).toBeNull();
    expect(preferredHarness(db, harnessPolicy(db, "worker", {}))).toBe("codex");
    const logged = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .flatMap((line) => parseHarnessLogLine(line, third).events);
    expect(logged.filter((e) => e.kind === "final").map((e) => e.kind === "final" && e.text)).toEqual([
      "Account usage limit",
      "This model's context window has been exceeded",
      "Done",
    ]);
  });
});
