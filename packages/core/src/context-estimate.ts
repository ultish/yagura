import type { HarnessEvent } from "./domain.js";

export const CHARS_PER_TOKEN = 4;
// An image costs far fewer tokens than its base64 has characters.
const BASE64_DATA = /"data":"[A-Za-z0-9+/=]{200,}"/g;

export const estimatedTokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

// What an event adds to the text the main session carries; a subagent's own messages never enter it.
export function carriedChars(e: HarnessEvent): number {
  if (e.kind === "text") return e.parentId ? 0 : e.text.length;
  if (e.kind === "tool_call") return e.parentId ? 0 : e.name.length + JSON.stringify(e.input ?? {}).length;
  if (e.kind === "tool_result") return e.parentId ? 0 : e.output.replace(BASE64_DATA, "").length;
  return 0;
}
