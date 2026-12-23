export interface Shot {
  name: string;
  subject: string;
  variant: string;
  change: "new" | "changed" | "slight" | "same" | "comparing";
  percent: number | null;
  top: number;
  after: number;
  before: number | null;
  runId: number;
  attemptId: number;
}

export interface UnitShots {
  shots: Shot[];
  comparing: number;
}

export function shotGroups(shots: Shot[]): { first: Shot; count: number }[] {
  const groups = new Map<string, { first: Shot; count: number }>();
  for (const s of shots) {
    const g = groups.get(s.subject);
    if (g) g.count++;
    else groups.set(s.subject, { first: s, count: 1 });
  }
  return [...groups.values()];
}

export function shotSummary({ shots, comparing }: UnitShots): string {
  const n = (change: Shot["change"]) => shots.filter((s) => s.change === change).length;
  const parts = [
    [n("changed"), "clearly changed"],
    [n("new"), "with no earlier picture"],
    [n("slight"), "changed slightly"],
    [n("same"), "look the same"],
    [comparing, "still being compared"],
  ] as const;
  const said = parts.filter(([count]) => count).map(([count, text]) => `${count} ${text}`);
  return `Screenshots: ${said.join(", ")}.`;
}
