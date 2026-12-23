import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessEvent } from "../domain.js";
import { contextLimit } from "../limits.js";
import { codexSkillFiles } from "../skills.js";
import type { HarnessAdapter } from "./adapter.js";
import { codexContextTokens } from "./codex-context.js";
import { codexHook } from "./codex-policy.js";
import { forgeGuardCommand } from "./forge-guard.js";

type CodexItem = {
  id: string;
  type: string;
  text?: string;
  phase?: "commentary" | "final_answer";
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  changes?: unknown;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  query?: string;
};

const quota = /usage[ _]limit|rate limit|rate_limit_exceeded|insufficient_quota|quota exceeded|\b429\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Codex names the reset only in this text, in local time: a bare time is today's, any other day has its date. It drops the seconds, so the
// window has surely reset only once the named minute is over.
function quotaReset(message: string): string | null {
  const m = /try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([ap])m/i.exec(message);
  if (!m) return null;
  const [, monthName, day, year, hour, minute, half] = m;
  const today = new Date();
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.getMonth();
  if (month < 0) return null;
  const hours = (Number(hour) % 12) + (half!.toLowerCase() === "p" ? 12 : 0);
  return new Date(Number(year ?? today.getFullYear()), month, Number(day ?? today.getDate()), hours, Number(minute) + 1).toISOString();
}

function createParser(): HarnessAdapter["parse"] {
  let answer = "";
  let error = "";
  let sessionId = "";
  const calls = new Set<string>();
  return (line) => {
    const event = JSON.parse(line) as {
      type: string;
      thread_id?: string;
      item?: CodexItem;
      usage?: { output_tokens?: number; context_tokens?: number };
      payload?: { type?: string; info?: { last_token_usage?: { input_tokens?: number } } };
      message?: string;
      error?: { message: string };
    };
    if (event.type === "thread.started" && event.thread_id) {
      sessionId = event.thread_id;
      return [{ kind: "session", sessionId, model: null, plugins: {} }];
    }
    if (event.type === "error") error = event.message ?? error;
    if (event.type === "event_msg" && event.payload?.type === "token_count") {
      const contextTokens = event.payload.info?.last_token_usage?.input_tokens;
      if (contextTokens) return [{ kind: "usage", outputTokens: 0, contextTokens }];
    }
    if (event.type === "turn.failed") {
      error = event.error?.message ?? error;
      return [
        ...(quota.test(error) ? [{ kind: "limit", status: "rejected", resetsAt: quotaReset(error) } as const] : []),
        { kind: "final", text: error, isError: true, stopReason: contextLimit.test(error) ? "context_limit" : null, costUsd: null },
      ];
    }
    if (event.type === "turn.completed") {
      return [
        { kind: "usage", outputTokens: event.usage?.output_tokens ?? 0, contextTokens: event.usage?.context_tokens ?? codexContextTokens(sessionId) },
        { kind: "final", text: answer, isError: false, stopReason: null, costUsd: null },
      ];
    }
    const item = event.item;
    if (event.type === "item.completed" && item?.type === "agent_message") {
      const text = item.text ?? "";
      if (item.phase !== "commentary") answer = text;
      return [{ kind: "text", text, parentId: null }];
    }
    const tool =
      item?.type === "command_execution"
        ? { name: "Bash", input: { command: item.command }, output: item.aggregated_output }
        : item?.type === "file_change"
          ? { name: "apply_patch", input: { changes: item.changes }, output: item.changes }
          : item?.type === "mcp_tool_call"
            ? { name: `mcp__${item.server}__${item.tool}`, input: item.arguments, output: item.error ?? item.result }
            : item?.type === "web_search"
              ? { name: "WebSearch", input: { query: item.query }, output: null }
              : null;
    if (item && tool) {
      const events: HarnessEvent[] = [];
      if (!calls.has(item.id)) {
        calls.add(item.id);
        events.push({ kind: "tool_call", name: tool.name, id: item.id, input: tool.input, parentId: null });
      }
      if (event.type === "item.completed") {
        events.push({
          kind: "tool_result",
          id: item.id,
          output: typeof tool.output === "string" ? tool.output : JSON.stringify(tool.output ?? ""),
          isError: item.status === "failed" || !!item.error || (typeof item.exit_code === "number" && item.exit_code !== 0),
          parentId: null,
        });
      }
      return events;
    }
    return [{ kind: "ignored", type: event.type }];
  };
}

const SHELL_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "LC_*", "YAGURA_SKILLS_DIR"];

export const codexAdapter: HarnessAdapter = {
  id: "codex",
  canResume: true,
  canRunWatchman: true,
  command(run) {
    const blockedArg = run.extraArgs.find((arg) =>
      /^(?:-s(?:=.*)?|--sandbox(?:=.*)?|-a(?:=.*)?|--ask-for-approval(?:=.*)?|--dangerously-bypass-(?:approvals-and-sandbox|hook-trust)|--full-auto|--yolo|-c|--config(?:=.*)?|--profile(?:=.*)?|-C|--cd(?:=.*)?|--add-dir(?:=.*)?)$/.test(
        arg,
      ),
    );
    if (blockedArg) throw new Error(`${blockedArg} changes Codex's permission, sandbox, or workspace roots and cannot be set in extra arguments`);
    const files = codexSkillFiles([...new Set(run.requiredSkills ?? [])], run.pluginDirs, undefined, run.cwd);
    const instructions = files.map(({ ref, file }) => `## ${ref}\nLocation: ${file}\n\n${readFileSync(file, "utf8")}`);
    const gitWrites = run.role === "worker" || run.role === "judge";
    const watchman = run.role === "watchman";
    const profile = "yagura-project-agent";
    const filesystem = [...(run.home ? [`${JSON.stringify(run.home)}="write"`] : []), ...(gitWrites ? ['":workspace_roots"={".git"="write"}'] : [])];
    const permissionArgs = watchman
      ? [
          "-c",
          'default_permissions="yagura-watchman"',
          "-c",
          'permissions.yagura-watchman.extends=":read-only"',
          "-c",
          "permissions.yagura-watchman.network.enabled=false",
          "-c",
          'web_search="disabled"',
          "-c",
          "features.apps=false",
          "-c",
          "features.code_mode=false",
          "-c",
          "features.code_mode_only=false",
          "-c",
          "features.skill_mcp_dependency_install=false",
          "-c",
          "agents.enabled=false",
          "-c",
          `permissions.yagura-watchman.filesystem={${[
            ...run.addDirs.map((dir) => `${JSON.stringify(dir)}="read"`),
            ...(run.home ? ["yagura.db", "yagura.db-shm", "yagura.db-wal"].map((file) => `${JSON.stringify(join(run.home!, file))}="write"`) : []),
          ].join(",")}}`,
        ]
      : run.sandboxProfile === "full-access"
        ? ["-c", 'default_permissions=":danger-full-access"']
        : [
            "-c",
            `default_permissions="${profile}"`,
            "-c",
            `permissions.${profile}.extends=":workspace"`,
            ...(run.sandboxProfile === "loopback" ? ["-c", "features.network_proxy=true"] : []),
            "-c",
            `permissions.${profile}.network.enabled=${run.sandboxProfile === "loopback"}`,
            ...(run.sandboxProfile === "loopback"
              ? [
                  "-c",
                  `permissions.${profile}.network.domains={"localhost"="allow","127.0.0.1"="allow","::1"="allow"}`,
                  "-c",
                  `permissions.${profile}.network.allow_upstream_proxy=false`,
                  "-c",
                  `permissions.${profile}.network.allow_local_binding=true`,
                ]
              : []),
            ...(filesystem.length ? ["-c", `permissions.${profile}.filesystem={${filesystem.join(",")}}`] : []),
          ];
    const shellEnv = [...new Set([...SHELL_ENV, ...(run.shellEnv ?? [])])];
    const attempt = shellEnv.includes("YAGURA_ATTEMPT");
    const forgeGuard = attempt ? forgeGuardCommand(run.pushes ? "worker" : "read-only") : null;
    const toolGuard = run.codexGuardCommand ?? forgeGuard;
    const hooks = [
      ...(toolGuard ? [codexHook("PreToolUse", toolGuard, watchman ? ".*" : "Bash")] : []),
      ...(attempt ? [codexHook("Stop", "yagura check-done --hook")] : []),
    ];
    const hookArgs = hooks.length
      ? ["-c", "features.hooks=true", ...hooks.flatMap(({ config }) => ["-c", config]), "-c", `hooks.state={${hooks.map(({ trust }) => trust).join(",")}}`]
      : [];
    const argv = [
      run.bin ?? "codex",
      "exec",
      ...(run.resume ? ["resume"] : []),
      ...run.extraArgs,
      "--json",
      "--skip-git-repo-check",
      "-c",
      'approval_policy="never"',
      "-c",
      'shell_environment_policy.inherit="all"',
      "-c",
      "shell_environment_policy.ignore_default_excludes=true",
      "-c",
      `shell_environment_policy.include_only=${JSON.stringify(shellEnv)}`,
      "-c",
      "features.multi_agent_v2=false",
      "-c",
      "agents.max_depth=1",
      ...permissionArgs,
      ...hookArgs,
      ...(run.model ? ["--model", run.model] : []),
      ...(run.resume ? [run.resume] : []),
      "-",
    ];
    const guidance = instructions.length
      ? `\n\n# Skill instructions supplied by Yagura\nRead and follow the supplied skills before working. If the brief or a skill says to use Claude's Skill tool, use these included instructions or read the skill's SKILL.md directly. Use the Location to resolve referenced files.\n\n${instructions.join("\n\n")}`
      : "";
    return {
      argv,
      stdin: `${run.prompt}${guidance}${watchman ? "" : "\n\nUse the Yagura CLI to record your result. Yagura owns forge operations, including pull requests, merges, and publishing."}`,
      skills: files.map(({ ref }) => ref),
    };
  },
  createParser,
  parse: (line) => createParser()(line),
};
