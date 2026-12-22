import { closeSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// exec reports summed usage across model requests. The local session log
// includes the input size of the last request, which is useful for resuming.
export function codexContextTokens(sessionId: string): number {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return 0;
  const started = Number.parseInt(sessionId.replaceAll("-", "").slice(0, 12), 16);
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  for (const day of [0, -1, 1]) {
    const date = new Date(started + day * 86400000);
    const dir = join(root, ...date.toISOString().slice(0, 10).split("-"));
    try {
      const file = readdirSync(dir).find((name) => name.endsWith(`-${sessionId}.jsonl`));
      if (!file) continue;
      const fd = openSync(join(dir, file), "r");
      try {
        const size = fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(size, 256 * 1024));
        const count = readSync(fd, tail, 0, tail.length, size - tail.length);
        for (const line of tail.toString("utf8", 0, count).split("\n").reverse()) {
          if (!line.startsWith("{") || !line.includes('"token_count"')) continue;
          const event = JSON.parse(line);
          const tokens = event.type === "event_msg" && event.payload?.type === "token_count" ? event.payload.info?.last_token_usage?.input_tokens : null;
          if (typeof tokens === "number" && tokens > 0) return tokens;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // A session can be ephemeral or its log may still be flushing.
    }
  }
  return 0;
}
