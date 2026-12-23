import type { HarnessEvent } from "../domain.js";
import type { HarnessAdapter, HarnessRun } from "./adapter.js";
import { forgeGuardCommand, PR_DENIED_TOOLS } from "./forge-guard.js";

type Block = { type: string; [k: string]: unknown };
type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
};

function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "object" && c && "text" in c ? String(c.text) : JSON.stringify(c))).join("\n");
  return JSON.stringify(content ?? "");
}

type RateLimitInfo = { status?: string; resetsAt?: number };
const LIMIT_STATUSES = ["allowed", "allowed_warning", "rejected"] as const;

function limitEvent(info: RateLimitInfo | undefined, refused: boolean): HarnessEvent {
  const status = refused ? "rejected" : (LIMIT_STATUSES.find((s) => s === info?.status) ?? "allowed");
  return { kind: "limit", status, resetsAt: typeof info?.resetsAt === "number" ? new Date(info.resetsAt * 1000).toISOString() : null };
}

const inputTokens = (u: Usage) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

export function parseClaudeLine(line: string): HarnessEvent[] {
  if (!line.trim()) return [];
  const o = JSON.parse(line) as Record<string, unknown>;
  const parentId = (o.parent_tool_use_id as string | null | undefined) ?? null;

  if (o.type === "system" && o.subtype === "init") {
    const plugins: Record<string, string> = {};
    for (const p of (o.plugins as { name: string; version?: string }[] | undefined) ?? []) plugins[p.name] = p.version ?? "unknown";
    return [{ kind: "session", sessionId: String(o.session_id), model: (o.model as string) ?? null, plugins }];
  }

  // Some endpoints report input usage only here, at the end of a response. Output stays counted from the assistant lines.
  if (o.type === "stream_event") {
    const event = o.event as { type: string; usage?: Usage };
    const contextTokens = event.type === "message_delta" && !parentId && event.usage ? inputTokens(event.usage) : 0;
    return [contextTokens ? { kind: "usage", outputTokens: 0, contextTokens } : { kind: "partial" }];
  }

  if (o.type === "assistant") {
    const message = o.message as { content: Block[]; usage?: Usage };
    const events: HarnessEvent[] = [];
    for (const b of message.content) {
      if (b.type === "text" && typeof b.text === "string" && b.text) events.push({ kind: "text", text: b.text, parentId });
      if (b.type === "tool_use") events.push({ kind: "tool_call", id: String(b.id), name: String(b.name), input: b.input, parentId });
    }
    const u = message.usage;
    if (u)
      events.push({
        kind: "usage",
        outputTokens: u.output_tokens ?? 0,
        contextTokens: inputTokens(u),
      });
    // claude reports a refused request as an assistant message; a usage limit carries the window it hit.
    if (o.error === "rate_limit") events.push(limitEvent((o.api_error_params as { rate_limit_info?: RateLimitInfo } | undefined)?.rate_limit_info, true));
    return events;
  }

  if (o.type === "user") {
    const message = o.message as { content: Block[] | string };
    if (o.isReplay === true) return [{ kind: "user_text", text: stringifyContent(message.content) }];
    if (!Array.isArray(message.content)) return [];
    return message.content
      .filter((b) => b.type === "tool_result")
      .map((b) => ({
        kind: "tool_result" as const,
        id: String(b.tool_use_id),
        output: stringifyContent(b.content),
        isError: b.is_error === true,
        parentId,
      }));
  }

  // The result's last iteration is the final request's size, for endpoints that report input usage nowhere else.
  if (o.type === "result") {
    const iterations = (o.usage as { iterations?: Usage[] } | undefined)?.iterations;
    const contextTokens = iterations?.length ? inputTokens(iterations[iterations.length - 1]!) : 0;
    return [
      ...(contextTokens ? [{ kind: "usage" as const, outputTokens: 0, contextTokens }] : []),
      {
        kind: "final",
        text: typeof o.result === "string" ? o.result : "",
        isError: o.is_error === true,
        stopReason: (o.terminal_reason as string) ?? (o.stop_reason as string) ?? null,
        costUsd: typeof o.total_cost_usd === "number" ? o.total_cost_usd : null,
      },
    ];
  }

  if (o.type === "rate_limit_event") return [limitEvent(o.rate_limit_info as RateLimitInfo | undefined, false)];

  return [{ kind: "ignored", type: [o.type, o.subtype].filter(Boolean).join(":") }];
}

const FORGE_GUARD = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: forgeGuardCommand("forge"), timeout: 10 }] }] },
});

// Only a worker pushes, and only its own branch through the relay.
const PUSH_DENIED = "Bash(git push:*)";

const claudeMessage = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

export const claudeAdapter: HarnessAdapter = {
  id: "claude",
  canResume: true,
  // The session may start subagents; they may not start any. Claude Code refuses the spawn and tells the subagent to do the work itself.
  env: { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1" },
  command(run: HarnessRun) {
    const argv = [
      run.bin ?? "claude",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--input-format",
      "stream-json",
      "--replay-user-messages",
      "--include-partial-messages",
      "--permission-mode",
      run.permissionMode,
      ...run.pluginDirs.flatMap((d) => ["--plugin-dir", d]),
      ...run.addDirs.flatMap((d) => ["--add-dir", d]),
      ...(run.allowedTools?.length ? ["--allowed-tools", run.allowedTools.join(",")] : []),
      "--disallowed-tools",
      [...(run.disallowedTools ?? []), ...(run.pushes ? [] : [PUSH_DENIED]), ...PR_DENIED_TOOLS].join(","),
      "--settings",
      run.settings ?? FORGE_GUARD,
      ...(run.model ? ["--model", run.model] : []),
      ...(run.resume ? ["--resume", run.resume] : []),
      ...run.extraArgs,
    ];
    return { argv, stdin: claudeMessage(run.prompt) };
  },
  message: claudeMessage,
  parse: parseClaudeLine,
};
