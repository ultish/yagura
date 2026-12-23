import type { Attempt } from "@yagura/core";
import type { ProjectDetail, UnitView } from "../api";
import { duration, sha } from "./format";

export const isBuild = (u: { type: string }) => u.type === "work";

const ROLES: Record<string, string> = { plan: "project lead", work: "worker" };
// The role yagura stored when it started the agent decides its name; the unit's type is only for attempts from before roles were stored.
const STORED: Record<string, string> = {
  planner: "project lead",
  worker: "worker",
  judge: "judge",
  lead: "unit lead",
  watchman: "watchman",
};
export const roleOf = (unitType: string, _harness?: string, _attemptN?: number, role?: string | null) =>
  (role && STORED[role]) || (ROLES[unitType] ?? unitType);

export type StageName = "plan" | "work" | "judge" | "merge";
export type Light = "lit" | "flame" | "bell" | "ember" | "wait" | "off";
export interface Stage {
  name: StageName;
  light: Light;
  label: string | null;
  href: string | null;
}

export type Tone = "bell" | "lamp" | "info" | "pine" | "muted";
export type Group = "bell" | "lit" | "waiting" | "merged" | "dropped";

const running = (attempts: Attempt[]) => attempts.find((a) => a.state === "running") ?? null;
const runningJudge = (u: UnitView) => running(u.attempts.filter((a) => a.role === "judge"));
const elapsed = (a: Attempt, now: number) => (a.startedAt ? duration(now - Date.parse(a.startedAt)) : "");

// A plan row is an agent job, not a slice of work: it is named by its agent once one has started.
export const jobName = (u: UnitView): string => {
  const a = u.attempts.at(-1);
  return a ? `A${a.agentNo}` : `its ${u.type}`;
};

export function openGateFor(d: ProjectDetail, u: UnitView) {
  return d.gates.find((g) => g.unitId === u.id && g.state === "open") ?? null;
}

export function waitingReason(d: ProjectDetail, u: UnitView): string | null {
  return d.waiting.find((w) => w.unitId === u.id)?.reason ?? null;
}

// A unit of another project has no row here to draw a line to, so it is named under the unit that comes after it.
export function elsewhereAfter(d: ProjectDetail, u: UnitView, refName: (ref: string) => string = (ref) => ref): string | null {
  const named = (d.elsewhere ?? [])
    .filter((e) => e.unitId === u.id)
    .map((e) => (e.state === "merged" || e.state === "dropped" ? `${refName(e.name)} (${e.state})` : refName(e.name)));
  return named.length ? `after ${named.join(", ")}` : null;
}

export function stages(d: ProjectDetail, u: UnitView, now: number): Stage[] {
  const builder = running(u.attempts.filter((a) => a.role !== "judge" && a.role !== "lead"));
  const judge = runningJudge(u);
  const gate = openGateFor(d, u);
  const past = (s: string[]) => s.includes(u.state);

  const workLight: Stage = builder
    ? { name: "work", light: "flame", label: `worker · ${elapsed(builder, now)}`, href: null }
    : past(["judging", "ready", "merged"])
      ? { name: "work", light: "lit", label: null, href: null }
      : u.state === "stuck"
        ? { name: "work", light: "ember", label: "stuck", href: null }
        : waitingReason(d, u)
          ? { name: "work", light: "wait", label: null, href: null }
          : { name: "work", light: "off", label: null, href: null };
  const judgeLight: Stage = judge
    ? { name: "judge", light: "flame", label: `judge · ${elapsed(judge, now)}`, href: null }
    : past(["ready", "merged"])
      ? { name: "judge", light: "lit", label: null, href: null }
      : u.state === "judging"
        ? { name: "judge", light: "wait", label: "queued", href: null }
        : { name: "judge", light: "off", label: null, href: null };
  const mergeLight: Stage = past(["merged"])
    ? { name: "merge", light: "lit", label: null, href: null }
    : u.state === "ready" && gate
      ? { name: "merge", light: "bell", label: gate.options.includes("accept") ? "accept?" : gate.kind === "land" ? "merge?" : "asks you", href: null }
      : u.state === "ready"
        ? { name: "merge", light: "flame", label: "ready", href: null }
        : { name: "merge", light: "off", label: null, href: null };
  const lastRun = (attempts: Attempt[]) => running(attempts) ?? attempts.at(-1) ?? null;
  const unitHref = `/p/${d.project.id}/u/${u.seq}`;
  const workRun = lastRun(u.attempts.filter((a) => a.role !== "judge" && a.role !== "lead"));
  const judgeRun = lastRun(u.attempts.filter((a) => a.role === "judge"));
  return [
    { name: "plan", light: "lit", label: null, href: unitHref },
    { ...workLight, href: workRun ? `/a/${workRun.id}` : null },
    { ...judgeLight, href: judgeRun ? `/a/${judgeRun.id}` : null },
    { ...mergeLight, href: mergeLight.light === "off" ? null : unitHref },
  ];
}

export function statusLine(d: ProjectDetail, u: UnitView, now: number): { text: string; tone: Tone } {
  const line = unitStatus(d, u, now);
  if (runNumber(d, u) !== null && queueNumber(d, u) === null) return line;
  return u.runNext != null && u.state !== "merged" && u.state !== "dropped" ? { ...line, text: `${line.text} Marked to run next.` } : line;
}

// A unit's place in its project's queue for an agent slot, counted from 1, or null when it is not waiting only for a slot.
export function queueNumber(d: ProjectDetail, u: UnitView): number | null {
  const at = (d.queue ?? []).indexOf(u.id);
  return at < 0 ? null : at + 1;
}

// A unit's place in the order its project's units are expected to run in, counted from 1, or null when that cannot be foreseen.
export function runNumber(d: ProjectDetail, u: UnitView): number | null {
  const at = (d.runOrder ?? []).indexOf(u.id);
  return at < 0 ? null : at + 1;
}

export const byRunOrder = (d: ProjectDetail) => (a: UnitView, b: UnitView) => (runNumber(d, a) ?? Infinity) - (runNumber(d, b) ?? Infinity) || a.seq - b.seq;

// What a waiting unit starts after, in a few words.
export function startsAfter(d: ProjectDetail, u: UnitView, refName?: (ref: string) => string): string | null {
  if (u.state !== "waiting") return null;
  const open = d.units.filter((x) => u.after.includes(x.id) && x.state !== "merged" && x.state !== "dropped");
  const asks = open.filter((x) => groupOf(d, x) === "bell").map((x) => `U${x.seq}`);
  const names = open.map((x) => `U${x.seq}`);
  const reason = names.length ? `after ${names.join(", ")} ${names.length === 1 ? "merges" : "merge"}` : null;
  const elsewhere = elsewhereAfter(d, u, refName);
  const text = [
    u.heldAt ? "paused by you" : null,
    reason,
    elsewhere,
    !reason && !elsewhere ? waitingReason(d, u) : null,
    asks.length ? `${asks.join(", ")} ${asks.length === 1 ? "needs" : "need"} you` : null,
    u.runNext != null ? "you marked it next" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return text || null;
}

function haltedLine(d: ProjectDetail): { text: string; tone: Tone } | null {
  const p = d.project;
  if (p.andonReason) return { text: `Project stopped (${p.andonReason}); it will not start until the stop is cleared.`, tone: "bell" };
  if (p.state === "paused") return { text: "Project paused; it will not start until the project resumes.", tone: "muted" };
  if (p.state === "closed" || p.state === "closing") return { text: `Project ${p.state}; it will not start.`, tone: "muted" };
  return null;
}

function queued(d: ProjectDetail, u: UnitView, label: string, fallback: string, what = "waiting for an agent slot"): { text: string; tone: Tone } {
  const n = queueNumber(d, u);
  if (n === null) return { text: fallback, tone: "muted" };
  const slots = d.slotsFull ? " The agent slots are full." : "";
  return { text: `${label} #${n}; ${what}.${slots}`, tone: "muted" };
}

function unitStatus(d: ProjectDetail, u: UnitView, now: number): { text: string; tone: Tone } {
  const work = running(u.attempts);
  const tries = `try ${u.attempts.filter((a) => a.role !== "judge" && a.role !== "lead").length} of ${u.maxAttempts}`;
  const repo = u.repoId ?? "the repo";
  const idle = (u.state === "waiting" || u.state === "building" || u.state === "judging") && !work;
  const halted = idle ? haltedLine(d) : null;
  if (u.heldAt && u.state !== "merged" && u.state !== "dropped")
    return { text: `Paused by you${u.holdReason ? `: ${u.holdReason}` : ""}. Nothing starts until you resume it.`, tone: "bell" };
  switch (u.state) {
    case "building":
      if (work) return { text: `Worker running for ${elapsed(work, now)} (${tries}).`, tone: "lamp" };
      return halted ?? queued(d, u, "Queued", "Worker starting.");
    case "waiting": {
      if (halted) return halted;
      const w = waitingReason(d, u);
      const n = runNumber(d, u);
      if (w && n !== null) return { text: `#${n} to run: ${startsAfter(d, u) ?? w}.`, tone: "muted" };
      return w ? { text: `Blocked: ${w}.`, tone: "muted" } : queued(d, u, "Queued", "Ready to start.");
    }
    case "judging": {
      const j = runningJudge(u);
      if (j) return { text: `The judge is looking at it (${elapsed(j, now)}).`, tone: "lamp" };
      return halted ?? queued(d, u, "Queued", "Handed off; the judge is next.", "the judge waits for an agent slot");
    }
    case "ready": {
      const ask = openGateFor(d, u);
      if (ask?.options.includes("accept")) return { text: `Approved with no code changes; waits for you: ${ask.question}`, tone: "bell" };
      return ask
        ? { text: `Approved; its pull request on ${repo} waits for you: ${ask.question}`, tone: "bell" }
        : { text: `Approved; waiting for CI and the merge on ${repo}.`, tone: "info" };
    }
    case "merged":
      return { text: u.mergedSha ? `Merged ${sha(u.mergedSha)} on ${repo}.` : "Done.", tone: "pine" };
    case "stuck": {
      const ask = openGateFor(d, u);
      return ask ? { text: `Stuck; it asks you: ${ask.question}`, tone: "bell" } : { text: `Stuck. ${u.blockedReason ?? "No reason recorded."}`, tone: "bell" };
    }
    case "dropped":
      return { text: "Dropped.", tone: "muted" };
  }
}

export interface DepLine {
  tone: "pine" | "amber" | "bell" | "muted";
  // Only a unit that is really waiting moves; a line that is just a relationship stays still.
  moving: boolean;
  label: string;
}

// How an `after` line on the project page looks: `dep.unitId` comes after `dep.dependsOn`.
export function depLine(d: ProjectDetail, dep: { unitId: number; dependsOn: number }): DepLine {
  const later = d.units.find((u) => u.id === dep.unitId)!;
  const earlier = d.units.find((u) => u.id === dep.dependsOn)!;
  const named = `U${later.seq} comes after U${earlier.seq}`;
  if (earlier.state === "dropped") return { tone: "muted", moving: false, label: `${named} (dropped)` };
  if (earlier.state === "merged") return { tone: "pine", moving: false, label: `${named} (merged)` };
  const waiting = d.waiting.some((w) => w.unitId === later.id);
  if (!waiting) return { tone: "amber", moving: false, label: named };
  const needsYou = d.gates.some((g) => g.unitId === earlier.id && g.state === "open");
  const why = `U${later.seq} waits for U${earlier.seq} to merge`;
  return { tone: needsYou ? "bell" : "amber", moving: true, label: needsYou ? `${why}, and U${earlier.seq} waits for you` : why };
}

export function groupOf(d: ProjectDetail, u: UnitView): Group {
  if (u.state === "stuck" || openGateFor(d, u)) return "bell";
  if (u.state === "merged") return "merged";
  if (u.state === "dropped") return "dropped";
  if (u.heldAt) return "bell";
  if (["building", "judging", "ready"].includes(u.state)) return "lit";
  return "waiting";
}

// What the developer can do to a unit, on its page and its project row alike. The daemon refuses the rest.
export type UnitAction = "answer" | "retry" | "ask-lead" | "stop" | "run-next" | "unrun-next" | "hold" | "release" | "drop" | "disagree";
export function unitActions(
  u: { state: string; type: string; heldAt?: string | null; runNext?: number | null },
  openGates: number,
  agentRunning: boolean,
): UnitAction[] {
  const out: UnitAction[] = [];
  if (openGates) out.push("answer");
  if (u.state === "stuck" && !agentRunning) out.push("retry");
  if (u.type === "work" && ((u.state === "stuck" && !agentRunning) || u.state === "ready")) out.push("ask-lead");
  if (agentRunning) out.push("stop");
  if (u.type === "work" && u.state !== "merged" && u.state !== "dropped") out.push(u.runNext == null ? "run-next" : "unrun-next");
  if (u.type === "work" && u.state !== "merged" && u.state !== "dropped") out.push(u.heldAt ? "release" : "hold", "drop");
  if (u.state === "merged") out.push("disagree");
  return out;
}

// The unit's colour: vermilion when it needs the developer, pine once merged, amber while it moves.
export function unitTone(state: string, openGates: number): "bell" | "lamp" | "pine" | "muted" {
  if (openGates || state === "stuck") return "bell";
  if (state === "merged") return "pine";
  if (state === "dropped" || state === "waiting") return "muted";
  return "lamp";
}

export function latestAttempt(u: UnitView): Attempt | null {
  return running(u.attempts) ?? u.attempts.at(-1) ?? null;
}
