const MINUTE_KEYS = new Set(["plan", "work", "judge", "doctor", "watchman"].map((r) => `timebox.${r}_seconds`));

// Stored, served and typed on the CLI in seconds; the dashboard shows these in minutes.
export function settingUnit(key: string | undefined): "minutes" | null {
  return key !== undefined && MINUTE_KEYS.has(key) ? "minutes" : null;
}

export function settingShown(value: unknown, lines = false, key?: string): string {
  if (value === null) return "";
  if (typeof value === "number" && settingUnit(key)) return String(Math.round((value / 60) * 1e6) / 1e6);
  if (Array.isArray(value)) return value.join(lines ? "\n" : " ");
  return String(value);
}

// A list is typed as names separated by spaces, commas, or both; a list whose entries hold spaces is typed one per line.
export function settingParsed(fallback: unknown, text: string, lines = false, key?: string): unknown {
  const t = text.trim();
  if (settingUnit(key)) {
    const minutes = t === "" ? NaN : Number(t);
    const seconds = Math.round(minutes * 60);
    if (!Number.isFinite(minutes) || !(seconds > 0)) throw new Error("Enter a number of minutes above 0, such as 20 or 1.5.");
    return seconds;
  }
  if (typeof fallback === "number") return t === "" ? null : Number(t);
  if (typeof fallback === "boolean") return t === "true";
  if (Array.isArray(fallback)) return (lines ? t.split("\n").map((l) => l.trim()) : t.split(/[\s,]+/)).filter(Boolean);
  return t === "" && fallback === null ? null : t;
}
