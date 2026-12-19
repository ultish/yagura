import { readFileSync } from "node:fs";
import type { HarnessEvent } from "../domain.js";
import { contextLimit } from "../limits.js";
import { codexSkillFiles } from "../skills.js";
import type { HarnessAdapter } from "./adapter.js";

type CodexItem = {
  id: string;
  type: string;
  text?: string;
  phase?: "commentary" | "final_answer";
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
};

const quota = /usage[ _]limit|rate limit|rate_limit_exceeded|insufficient_quota|quota exceeded|\b429\b/i;

function createParser(): HarnessAdapter["parse"] {
  let answer = "";
  let error = "";
  const commands = new Set<string>();
  return (line) => {
    const event = JSON.parse(line) as {
      type: string;
      thread_id?: string;
      item?: CodexItem;
      usage?: { output_tokens?: number };
      message?: string;
      error?: { message: string };
    };
    if (event.type === "thread.started" && event.thread_id) return [{ kind: "session", sessionId: event.thread_id, model: null, plugins: {} }];
    if (event.type === "error") error = event.message ?? error;
    if (event.type === "turn.failed") {
      error = event.error?.message ?? error;
      return [
        ...(quota.test(error) ? [{ kind: "limit", status: "rejected", resetsAt: null } as const] : []),
        { kind: "final", text: error, isError: true, stopReason: contextLimit.test(error) ? "context_limit" : null, costUsd: null },
      ];
    }
    if (event.type === "turn.completed") {
      return [
        { kind: "usage", outputTokens: event.usage?.output_tokens ?? 0, contextTokens: 0 },
        { kind: "final", text: answer, isError: false, stopReason: null, costUsd: null },
      ];
    }
    const item = event.item;
    if (event.type === "item.completed" && item?.type === "agent_message") {
      const text = item.text ?? "";
      if (item.phase !== "commentary") answer = text;
      return [{ kind: "text", text, parentId: null }];
    }
    if (item?.type === "command_execution") {
      const events: HarnessEvent[] = [];
      if (!commands.has(item.id)) {
        commands.add(item.id);
        events.push({ kind: "tool_call", name: "Bash", id: item.id, input: { command: item.command }, parentId: null });
      }
      if (event.type === "item.completed") {
        events.push({
          kind: "tool_result",
          id: item.id,
          output: item.aggregated_output ?? "",
          isError: item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0),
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
      /^(?:-s(?:=.*)?|--sandbox(?:=.*)?|-a(?:=.*)?|--ask-for-approval(?:=.*)?|--dangerously-bypass-approvals-and-sandbox|--full-auto|--yolo|-c|--config(?:=.*)?|--profile(?:=.*)?|-C|--cd(?:=.*)?|--add-dir(?:=.*)?)$/.test(
        arg,
      ),
    );
    if (blockedArg) throw new Error(`${blockedArg} changes Codex's permission, sandbox, or workspace roots and cannot be set in extra arguments`);
    const files = codexSkillFiles([...new Set(run.requiredSkills ?? [])], run.pluginDirs, undefined, run.cwd);
    const instructions = files.map(({ ref, file }) => `## ${ref}\nLocation: ${file}\n\n${readFileSync(file, "utf8")}`);
    const gitWrites = run.role === "worker" || run.role === "judge";
    const profile = "yagura-project-agent";
    const filesystem = [...(run.home ? [`${JSON.stringify(run.home)}="write"`] : []), ...(gitWrites ? ['":workspace_roots"={".git"="write"}'] : [])];
    const permissionArgs =
      run.sandboxProfile === "full-access"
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
      ...permissionArgs,
      ...(run.hooks ? ["-c", "features.hooks=true", "-c", `hooks=${JSON.stringify(run.hooks)}`, "--dangerously-bypass-hook-trust"] : []),
      ...(run.model ? ["--model", run.model] : []),
      ...(run.resume ? [run.resume] : []),
      "-",
    ];
    const guidance = instructions.length
      ? `\n\n# Skill instructions supplied by Yagura\nFollow these as the loaded skills named in your brief. Use their Location to resolve referenced files.\n\n${instructions.join("\n\n")}`
      : "";
    return {
      argv,
      stdin: `${run.prompt}${guidance}\n\nUse the Yagura CLI to record your result. Yagura owns forge operations, including pull requests, merges, and publishing.`,
      skills: files.map(({ ref }) => ref),
    };
  },
  createParser,
  parse: (line) => createParser()(line),
};
