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

// Match the same direct forge commands as the Claude harness. Git's relay still
// checks which branch a worker is allowed to push.
const FORGE_GUARD = String.raw`import { readFileSync } from "node:fs";
const { tool_input } = JSON.parse(readFileSync(0, "utf8"));
const command = String(tool_input?.command ?? "").replace(/["']/g, "");
const forge = /(?:^|[\s/;&|()])(?:gh\s+(?:--[^\s]+\s+)*pr|glab\s+(?:--[^\s]+\s+)*mr)(?=$|[\s;&|()])/;
const push = /(?:^|[\s/;&|()])git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+[^\s]+\s+|--[^\s]+\s+)*push(?=$|[\s;&|()])/;
const relayPush = process.argv[1] === "worker" && command.trim() === "git push";
if (forge.test(command) || (push.test(command) && !relayPush)) {
  process.stderr.write("Yagura owns forge operations. Workers can use plain git push to back up their assigned branch.\n");
  process.exitCode = 2;
}
`;

export function codexForgeGuard(worker: boolean): string {
  const script = FORGE_GUARD.replace(/'/g, `'\\''`);
  return `node --input-type=module -e '${script}' ${worker ? "worker" : "read-only"}`;
}
