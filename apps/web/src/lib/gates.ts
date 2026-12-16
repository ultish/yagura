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
// The answers a button can only number, so their full text has to be listed beside it.
export const numberedAnswers = (options: string[], labels: string[]) =>
  options.flatMap((option, i) => (option in OPTION_LABELS ? [] : [{ option, label: labels[i]! }]));
export const answerMeans = (option: string) => OPTION_MEANS[option] ?? `Answers with: ${option}`;

// Open gates that offer the same answers are one decision to the developer: they show one set of buttons that acts on every gate in the group.
export function groupGates<G extends { id: number; options: string[] }>(gates: G[]): (G & { ids: number[] })[] {
  const groups = new Map<string, (G & { ids: number[] })[]>();
  const out: (G & { ids: number[] })[] = [];
  for (const g of gates) {
    const key = g.options.length ? JSON.stringify(g.options) : null;
    const same = key && groups.get(key)?.[0];
    if (same) same.ids.push(g.id);
    else {
      const group = { ...g, ids: [g.id] };
      out.push(group);
      if (key) groups.set(key, [group]);
    }
  }
  return out;
}
