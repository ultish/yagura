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

// A button never carries the option's text: a known option has a word, any other is numbered across the page and its full text goes in the actions list.
export function answerLabels(gates: { id: number; options: string[] }[]): Map<number, string[]> {
  let n = 0;
  return new Map(gates.map((g) => [g.id, g.options.map((o) => (o in OPTION_LABELS ? gateOptionLabel(o) : `Answer ${++n}`))]));
}

const OPTION_MEANS: Record<string, string> = {
  land: "Merges the pull request now.",
  accept: "Accepts the proposal as it stands.",
  hold: "Holds the unit until you release it.",
  start: "Starts the unit.",
  seen: "Marks the report as read.",
};
export const answerMeans = (option: string) => OPTION_MEANS[option] ?? `Answers with: ${option}`;
