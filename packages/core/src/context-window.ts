const wildcard = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "i",
  );

export function parseContextWindow(entry: string): { pattern: string; tokens: number } | null {
  const at = entry.lastIndexOf("=");
  const pattern = entry.slice(0, at).trim();
  const tokens = Number(entry.slice(at + 1).trim());
  return at > 0 && pattern !== "" && Number.isInteger(tokens) && tokens > 0 ? { pattern, tokens } : null;
}

// The most specific configured entry (the most literal characters) wins; with none, the guess: 1M for a 1m model, else 200k.
export function contextWindow(model: string | null, windows: readonly string[] = []): number {
  let best: { specificity: number; tokens: number } | null = null;
  for (const entry of windows) {
    const parsed = parseContextWindow(entry);
    if (!parsed || !model || !wildcard(parsed.pattern).test(model)) continue;
    const specificity = parsed.pattern.replaceAll("*", "").length;
    if (!best || specificity > best.specificity) best = { specificity, tokens: parsed.tokens };
  }
  if (best) return best.tokens;
  return /1m|\[1m\]/.test(model ?? "") ? 1_000_000 : 200_000;
}
