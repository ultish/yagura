import type { HarnessEvent } from "../domain.js";
import type { HarnessAdapter } from "./adapter.js";

export function parseHarnessLogLine(line: string, adapter: HarnessAdapter): { raw: string; events: HarnessEvent[] } {
  try {
    const entry = JSON.parse(line);
    if (typeof entry?.yagura_raw === "string" && Array.isArray(entry.yagura_events)) return { raw: entry.yagura_raw, events: entry.yagura_events };
    return { raw: line, events: adapter.parse(line) };
  } catch {
    return { raw: line, events: [] };
  }
}
