import { duration } from "./format";

export function ifUnanswered(gate: { kind: string; defaultOption: string | null; deadline: string | null }, now: number): string | null {
  if (gate.kind === "report") return null;
  if (!gate.defaultOption) return "Waits for your answer.";
  if (gate.defaultOption === "hold") return "Holds until you answer.";
  if (!gate.deadline) return `Waits for you; the default is ${gate.defaultOption}.`;
  const left = Date.parse(gate.deadline) - now;
  return left > 0 ? `Takes ${gate.defaultOption} in ${duration(left)} if nobody answers.` : `Taking ${gate.defaultOption} now.`;
}

const OPTION_LABELS: Record<string, string> = { land: "Merge", accept: "Accept", hold: "Hold", start: "Start", seen: "Seen" };
export const gateOptionLabel = (option: string) => OPTION_LABELS[option] ?? option;

// Past this many characters the answers no longer fit beside a description without squeezing it.
const LONG_OPTIONS = 40;
export const longGateOptions = (options: string[]) => options.reduce((n, o) => n + gateOptionLabel(o).length, 0) > LONG_OPTIONS;

export const readRequestLabel = (forge: string) => (forge === "glab" || forge === "gitlab" ? "Read MR" : "Read PR");
