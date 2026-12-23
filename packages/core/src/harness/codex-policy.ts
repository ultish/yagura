import { createHash } from "node:crypto";

export function codexHook(event: "PreToolUse" | "Stop", command: string, matcher?: string) {
  const eventKey = event === "Stop" ? "stop" : "pre_tool_use";
  const key = `/<session-flags>/config.toml:${eventKey}:0:0`;
  // Codex 0.179 fingerprints the normalized declaration as sorted JSON.
  // Trust only this handler in the session layer, leaving other hooks subject to Codex's review.
  const onFailure = event === "PreToolUse" ? "block" : undefined;
  const normalized = { event_name: eventKey, hooks: [{ async: false, command, onFailure, timeout: 10, type: "command" }], matcher };
  const hash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  const fields = [`type="command"`, `command=${JSON.stringify(command)}`, "timeout=10", ...(onFailure ? ['onFailure="block"'] : [])];
  const group = `{${matcher ? `matcher=${JSON.stringify(matcher)},` : ""}hooks=[{${fields.join(",")}}]}`;
  return { config: `hooks.${event}=[${group}]`, trust: `${JSON.stringify(key)}={trusted_hash="sha256:${hash}"}` };
}
