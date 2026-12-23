import { byTime } from "./sort";
import { atEnd } from "./follow";
import { depLine, elsewhereAfter } from "./units";
import { proofLine } from "./proof";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inline } from "./markdown";

vi.mock("../ui/Link", () => ({ Link: () => null }));
import { upkeepMessage } from "./upkeep";
import { AGENT_EMOJI } from "@yagura/core";
import { ICONS } from "../ui/RoleIcon";
import { describe, expect, it, vi } from "vitest";
import type { BellItem, LogLine, ProjectDetail, ProjectSummary, UnitView } from "../api";
import { lineDiff } from "./linediff";
import { clip, clock, duration, modelName, when } from "./format";
import { announce, faviconHref, newItems, tabTitle } from "./bellalert";
import { codeAbout } from "./disagree";
import { gateOptionLabel, ifUnanswered, readRequestLabel } from "./gates";
import { groupHits, highlight } from "./search";
import { mentionHref, mentionQuery } from "./mention";
import { layoutScene, subLabel } from "./scene";
import { buildTimeline } from "./timeline";
import { byRunOrder, groupOf, isBuild, queueNumber, roleOf, stages, startsAfter, statusLine, unitActions, unitTone } from "./units";
import { edge, moveCounts, visited, wholePath } from "./statemap";

const line = (n: number, at: number, events: LogLine["events"]): LogLine => ({ line: n, at, raw: "", events });

describe("buildTimeline", () => {
  it("attaches results to calls, nests subagent steps, and drops the text the final message repeats", () => {
    const t = buildTimeline([
      line(0, 1000, [{ kind: "session", sessionId: "s", model: "claude-opus-5-5", plugins: { pstack: "0.5.0" } }]),
      line(1, 2000, [{ kind: "tool_call", id: "k", name: "Skill", input: { skill: "yagura:yagura-worker" }, parentId: null }]),
      line(2, 2500, [{ kind: "tool_result", id: "k", output: "Launching", isError: false, parentId: null }]),
      line(3, 3000, [
        { kind: "tool_call", id: "b", name: "Bash", input: { command: "python3 -m unittest\necho done" }, parentId: null },
        { kind: "usage", outputTokens: 10, contextTokens: 41000 },
      ]),
      line(4, 4000, [{ kind: "tool_result", id: "b", output: "OK", isError: false, parentId: null }]),
      line(5, 4500, [{ kind: "tool_call", id: "a", name: "Agent", input: { description: "scan tests" }, parentId: null }]),
      line(6, 4600, [{ kind: "tool_call", id: "r", name: "Read", input: { file_path: "/home/u/.yagura/worktrees/repo/p-u2.1/app/x.py" }, parentId: "a" }]),
      line(7, 5000, [{ kind: "text", text: "## Status\nsuccess", parentId: null }]),
      line(8, 5000, [{ kind: "final", text: "## Status\nsuccess", isError: false, stopReason: "end_turn", costUsd: 0.2 }]),
    ]);
    expect(t.model).toBe("claude-opus-5-5");
    expect(t.contextPeak).toBe(41000);
    expect(t.startedAt).toBe(1000);
    expect(t.steps.map((s) => s.kind)).toEqual(["skill", "tool", "tool", "final"]);
    expect(t.steps[1]).toMatchObject({ name: "Bash", summary: "python3 -m unittest …", output: "OK", at: 3000 });
    expect(t.steps[1]!.kind === "tool" && t.steps[1]!.full).toMatch(/^python3 -m unittest\n/);
    const agent = t.steps[2] as Extract<(typeof t.steps)[number], { kind: "tool" }>;
    expect(agent.children.map((c) => (c.kind === "tool" ? c.summary : c.kind))).toEqual(["app/x.py"]);
    expect(t.lastActivity).toBe("Read app/x.py");
  });
});

const unit = (over: Partial<UnitView>): UnitView =>
  ({
    id: 1 as never,
    projectId: "p",
    seq: 1,
    type: "work",
    state: "waiting",
    repoId: "r",
    base: null,
    goal: "g",
    acceptance: [],
    context: [],
    after: [],
    refs: [],
    notes: [],
    branch: null,
    approvedSha: null,
    mergedSha: null,
    playbook: null,
    scaffold: false,
    timeboxSeconds: 1800,
    maxAttempts: 2,
    createdByDrainId: null,
    createdAt: "",
    updatedAt: "",
    attempts: [],
    verdict: null,
    blockedReason: null,
    ...over,
  }) as unknown as UnitView;
const attempt = (over: object) =>
  ({ id: 9, unitId: 1, n: 1, agentNo: 9, state: "handed_off", startedAt: "2026-09-27T00:00:00Z", endedAt: null, ...over }) as never;
const detail = (units: UnitView[], over: Partial<ProjectDetail> = {}): ProjectDetail =>
  ({ project: { id: "p" }, units, gates: [], waiting: [], deps: [], ...over }) as ProjectDetail;
const NOW = Date.parse("2026-09-27T00:12:00Z");

describe("search", () => {
  it("highlights every word of the query, in any case", () => {
    expect(highlight("Discounts round half up", "round discount")).toEqual([
      { text: "Discount", match: true },
      { text: "s ", match: false },
      { text: "round", match: true },
      { text: " half up", match: false },
    ]);
    expect(highlight("costs 100% (a+b)", "(a+b)")).toEqual([
      { text: "costs 100% ", match: false },
      { text: "(a+b)", match: true },
    ]);
  });

  it("groups hits by kind in a fixed order, with each kind's full count", () => {
    const hit = (kind: string, ref: string) => ({ kind, ref, href: "", title: "", meta: "", text: "" });
    const groups = groupHits({ query: "x", total: 5, counts: { message: 3, unit: 2 }, hits: [hit("message", "m1"), hit("unit", "u1"), hit("unit", "u2")] });
    expect(groups.map((g) => [g.label, g.count, g.hits.map((h) => h.ref)])).toEqual([
      ["Units", 2, ["u1", "u2"]],
      ["Conversations", 3, ["m1"]],
    ]);
  });
});

describe("steering in the timeline", () => {
  it("shows the developer's messages but not yagura's own prompt, which the harness echoes first", () => {
    const t = buildTimeline([
      line(0, 1, [{ kind: "session", sessionId: "s", model: "m", plugins: {} }]),
      line(1, 2, [{ kind: "user_text", text: "# yagura brief" }]),
      line(2, 3, [{ kind: "tool_call", id: "a", name: "Bash", input: { command: "sleep 4" }, parentId: null }]),
      line(3, 4, [{ kind: "user_text", text: "use lib/parse.py instead" }]),
      line(4, 5, [{ kind: "final", text: "done", isError: false, stopReason: null, costUsd: 0 }]),
    ]);
    expect(t.steps.map((s) => (s.kind === "you" ? `you: ${s.text}` : s.kind))).toEqual(["tool", "you: use lib/parse.py instead", "final"]);
  });
});

describe("unit stages and status", () => {
  it("lights every stage of a merged unit", () => {
    const u = unit({ state: "merged", mergedSha: "153a90b04b" as never });
    expect(stages(detail([u]), u, NOW).map((s) => s.light)).toEqual(["lit", "lit", "lit", "lit"]);
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "Merged 153a90b on r.", tone: "pine" });
  });

  it("shows a held unit as needing the developer, who can release it or drop it", () => {
    const u = unit({ state: "building", heldAt: "2026-01-01T00:00:00Z" as never, holdReason: "schema not deployed" });
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "Paused by you: schema not deployed. Nothing starts until you resume it.", tone: "bell" });
    expect(groupOf(detail([u]), u)).toBe("bell");
    expect(unitActions(u, 0, false)).toEqual(["run-next", "release", "drop"]);
    expect(unitActions(unit({ state: "waiting" }), 0, false)).toEqual(["run-next", "hold", "drop"]);
  });

  it("offers Run next on an unfinished unit, undoes it once marked, and says which units are marked", () => {
    const marked = unit({ state: "waiting", runNext: 2 });
    expect(unitActions(marked, 0, false)).toEqual(["unrun-next", "hold", "drop"]);
    expect(statusLine(detail([marked]), marked, NOW).text).toMatch(/Marked to run next\.$/);
    const plain = unit({ state: "waiting", runNext: null });
    expect(statusLine(detail([plain]), plain, NOW).text).not.toMatch(/run next/);
    expect(unitActions(unit({ state: "merged" }), 0, false)).toEqual(["disagree"]);
  });

  it("numbers the units waiting for a slot, says when slots are full, and never promises a start while the project is halted", () => {
    const a = unit({ id: 1 as never, seq: 1, state: "waiting" });
    const b = unit({ id: 2 as never, seq: 2, state: "building", attempts: [] });
    const c = unit({ id: 3 as never, seq: 3, state: "waiting" });
    const d = detail([a, b, c], { queue: [2 as never, 1 as never], slotsFull: true });
    expect(statusLine(d, b, NOW)).toEqual({ text: "Queued #1; waiting for an agent slot. The agent slots are full.", tone: "muted" });
    expect(statusLine(d, a, NOW).text).toBe("Queued #2; waiting for an agent slot. The agent slots are full.");
    expect(statusLine(detail([a], { queue: [1 as never], slotsFull: false }), a, NOW).text).toBe("Queued #1; waiting for an agent slot.");
    expect(queueNumber(d, a)).toBe(2);
    expect(queueNumber(d, c)).toBeNull();
    const judging = unit({ id: 4 as never, seq: 4, state: "judging" });
    expect(statusLine(detail([judging], { queue: [4 as never] }), judging, NOW).text).toBe("Queued #1; the judge waits for an agent slot.");
    const running = unit({ id: 5 as never, seq: 5, state: "building", attempts: [attempt({ state: "running", role: "worker" })] });
    expect(queueNumber(detail([running], { queue: [] }), running)).toBeNull();
    const stopped = { project: { id: "p", state: "active", andonReason: "budget spent" } } as Partial<ProjectDetail>;
    expect(statusLine(detail([a], { ...stopped, queue: [] }), a, NOW)).toEqual({
      text: "Project stopped (budget spent); it will not start until the stop is cleared.",
      tone: "bell",
    });
    expect(statusLine(detail([a], { project: { id: "p", state: "paused", andonReason: null } as never, queue: [] }), a, NOW).text).toBe(
      "Project paused; it will not start until the project resumes.",
    );
    expect(statusLine(detail([a], { project: { id: "p", state: "closed", andonReason: null } as never, queue: [] }), a, NOW).text).toBe(
      "Project closed; it will not start.",
    );
  });

  it("says what a blocked unit waits for, without a queue number", () => {
    const a = unit({ id: 1 as never, seq: 1, state: "waiting" });
    const d = detail([a], { waiting: [{ unitId: 1, reason: "waiting for U3 to merge (now building)" }], queue: [] });
    expect(statusLine(d, a, NOW)).toEqual({ text: "Blocked: waiting for U3 to merge (now building).", tone: "muted" });
    expect(queueNumber(d, a)).toBeNull();
  });

  it("numbers the units that wait for others in run order, and says what each starts after", () => {
    const a = unit({ id: 1 as never, seq: 1, state: "judging" });
    const b = unit({ id: 2 as never, seq: 2, after: [1 as never] });
    const c = unit({ id: 3 as never, seq: 3, after: [1 as never, 2 as never] });
    const d = unit({ id: 4 as never, seq: 4, after: [1 as never], runNext: 1 });
    const waiting = [2, 3, 4].map((unitId) => ({ unitId, reason: "waiting for U1 to merge (now judging)" }));
    const p = detail([a, b, c, d], { waiting, queue: [], runOrder: [4 as never, 2 as never, 3 as never] });
    expect([b, c, d].sort(byRunOrder(p)).map((u) => u.seq)).toEqual([4, 2, 3]);
    expect([d, b, c].map((u) => statusLine(p, u, NOW).text)).toEqual([
      "#1 to run: after U1 merges · you marked it next.",
      "#2 to run: after U1 merges.",
      "#3 to run: after U1, U2 merge.",
    ]);
  });

  it("says when a waiting unit is behind one that needs the developer, and sorts it after the numbered ones", () => {
    const a = unit({ id: 1 as never, seq: 1, state: "stuck" });
    const b = unit({ id: 2 as never, seq: 2, after: [1 as never] });
    const c = unit({ id: 3 as never, seq: 3 });
    const p = detail([a, b, c], { queue: [3 as never], runOrder: [3 as never] });
    expect(startsAfter(p, b)).toBe("after U1 merges · U1 needs you");
    expect(startsAfter(p, c)).toBeNull();
    expect([b, c].sort(byRunOrder(p)).map((u) => u.seq)).toEqual([3, 2]);
  });

  it("puts a flame on the work stage while a worker runs", () => {
    const u = unit({ state: "building", attempts: [attempt({ state: "running", role: "worker" })] });
    expect(stages(detail([u]), u, NOW).map((s) => [s.light, s.label])).toEqual([
      ["lit", null],
      ["flame", "worker · 12m"],
      ["off", null],
      ["off", null],
    ]);
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "Worker running for 12m (try 1 of 2).", tone: "lamp" });
  });

  it("puts a flame on the judge stage while the judge runs", () => {
    const u = unit({ state: "judging", attempts: [attempt({ id: 4, role: "worker" }), attempt({ id: 5, state: "running", role: "judge" })] });
    expect(stages(detail([u]), u, NOW).map((s) => [s.light, s.label, s.href])).toEqual([
      ["lit", null, "/p/p/u/1"],
      ["lit", null, "/a/4"],
      ["flame", "judge · 12m", "/a/5"],
      ["off", null, null],
    ]);
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "The judge is looking at it (12m).", tone: "lamp" });
  });

  it("rings the merge bell when a ready unit has an open gate, and groups it with the bell", () => {
    const u = unit({ state: "ready" });
    const gate = { id: 3, unitId: 1, state: "open", kind: "land", question: "Merge U1's pull request on r?", options: ["land", "hold"] };
    const d = detail([u], { gates: [gate] as never });
    expect(stages(d, u, NOW).map((s) => [s.light, s.label])).toEqual([
      ["lit", null],
      ["lit", null],
      ["lit", null],
      ["bell", "merge?"],
    ]);
    expect(statusLine(d, u, NOW)).toEqual({ text: "Approved; its pull request on r waits for you: Merge U1's pull request on r?", tone: "bell" });
    expect(groupOf(d, u)).toBe("bell");
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "Approved; waiting for CI and the merge on r.", tone: "info" });
  });

  it("asks to accept, not merge, a ready unit that made no code changes", () => {
    const u = unit({ state: "ready" });
    const question = "U1 is approved at abc but made no code changes against main, and has no pull/merge request. Accept it as done?";
    const gate = { id: 3, unitId: 1, state: "open", kind: "land", question, options: ["accept", "hold"] };
    const d = detail([u], { gates: [gate] as never });
    expect(stages(d, u, NOW).at(-1)).toMatchObject({ light: "bell", label: "accept?" });
    expect(statusLine(d, u, NOW)).toEqual({ text: `Approved with no code changes; waits for you: ${question}`, tone: "bell" });
    expect(gate.options.map(gateOptionLabel)).toEqual(["Accept", "Hold"]);
    expect(["land", "hold", "start", "seen", "keep it"].map(gateOptionLabel)).toEqual(["Merge", "Hold", "Start", "Seen", "keep it"]);
  });

  it("names the button after the forge: PR on GitHub, MR on GitLab", () => {
    expect(["gh", "github"].map(readRequestLabel)).toEqual(["Read PR", "Read PR"]);
    expect(["glab", "gitlab"].map(readRequestLabel)).toEqual(["Read MR", "Read MR"]);
  });

  it("puts the ember on the work stage of a stuck unit", () => {
    const u = unit({ state: "stuck", blockedReason: "used 2 of 2 attempts" });
    expect(stages(detail([u]), u, NOW).map((s) => s.light)).toEqual(["lit", "ember", "off", "off"]);
    expect(statusLine(detail([u]), u, NOW)).toEqual({ text: "Stuck. used 2 of 2 attempts", tone: "bell" });
    expect(groupOf(detail([u]), u)).toBe("bell");
  });

  it("shows a waiting unit with a dotted beacon and its reason", () => {
    const u = unit({ state: "waiting" });
    const d = detail([u], { waiting: [{ unitId: 1, reason: "after U3, now building" }] });
    expect(stages(d, u, NOW)[1]!.light).toBe("wait");
    expect(statusLine(d, u, NOW).text).toBe("Blocked: after U3, now building.");
  });
});

describe("the unit page's status card and state graphic", () => {
  it("offers the developer only what the daemon accepts in each state", () => {
    const work = (state: string) => ({ state, type: "work" });
    expect(unitActions(work("stuck"), 1, false)).toEqual(["answer", "retry", "ask-lead", "run-next", "hold", "drop"]);
    expect(unitActions(work("stuck"), 0, true)).toEqual(["stop", "run-next", "hold", "drop"]);
    expect(unitActions(work("judging"), 0, true)).toEqual(["stop", "run-next", "hold", "drop"]);
    expect(unitActions(work("building"), 0, true)).toEqual(["stop", "run-next", "hold", "drop"]);
    expect(unitActions(work("building"), 0, false)).toEqual(["run-next", "hold", "drop"]);
    expect(unitActions(work("waiting"), 0, false)).toEqual(["run-next", "hold", "drop"]);
    expect(unitActions(work("ready"), 1, false)).toEqual(["answer", "ask-lead", "run-next", "hold", "drop"]);
    expect(unitActions(work("merged"), 0, false)).toEqual(["disagree"]);
    expect(unitActions(work("dropped"), 0, false)).toEqual([]);
    expect(unitActions({ state: "building", type: "plan" }, 0, true)).toEqual(["stop"]);
  });

  it("colours a unit vermilion when it needs you, pine once merged, amber while it moves", () => {
    expect(["building", "judging", "ready", "stuck", "merged", "dropped", "waiting"].map((s) => unitTone(s, 0))).toEqual([
      "lamp",
      "lamp",
      "lamp",
      "bell",
      "pine",
      "muted",
      "muted",
    ]);
    expect(unitTone("ready", 1)).toBe("bell");
  });

  it("counts repeated moves and threads one path through a two-round unit", () => {
    const moves = [
      { from: "waiting", to: "building" },
      { from: "building", to: "judging" },
      { from: "judging", to: "building" },
      { from: "building", to: "judging" },
      { from: "judging", to: "ready" },
    ] as const;
    expect([...moveCounts(moves)]).toEqual([
      ["waiting>building", 1],
      ["building>judging", 2],
      ["judging>building", 1],
      ["judging>ready", 1],
    ]);
    expect([...visited(moves)].sort()).toEqual(["building", "judging", "ready", "waiting"]);
    expect(wholePath(moves)).toBe("M70,55 L260,55 Q355,25 450,55 Q355,85 260,55 Q355,25 450,55 L640,55");
    expect(edge("judging", "judging").d).toBe("M440,37 C416,-7 484,-7 460,37");
    expect(edge("waiting", "stuck").d).toBe("M70,55 Q238.75,192.5 450,140");
  });
});

const summary = (
  id: string,
  over: Partial<ProjectSummary> & { state?: string; after?: string[]; closedAt?: string | null; created?: string } = {},
): ProjectSummary =>
  ({
    project: {
      id,
      name: id,
      state: over.state ?? "active",
      after: over.after ?? [],
      closedAt: over.closedAt ?? null,
      andonReason: null,
      createdAt: over.created ?? `2026-09-2${id.length}`,
    },
    workCounts: {},
    running: 0,
    planning: false,
    maxInFlight: 3,
    openGates: 0,
    blocked: 0,
    lastLanded: null,
    summary: null,
    unitWaits: [],
    lastActivityAt: over.lastActivityAt ?? `2026-09-2${id.length}`,
    ...over,
  }) as ProjectSummary;

describe("layoutScene", () => {
  it("orders and labels open towers by urgency and excludes closed projects", () => {
    const all = [
      summary("idle"),
      summary("busy", { running: 2, planning: true }),
      summary("ringing", { openGates: 1, blocked: 1 }),
      summary("old", { state: "closed", closedAt: "2026-09-20T00:00:00Z" }),
      summary("fresh", { state: "closed", closedAt: "2026-09-26T20:00:00Z" }),
    ];
    const { towers, quiet } = layoutScene(all, NOW);
    expect(towers.map((t) => [t.s.project.id, t.sub, t.ringing, t.dim])).toEqual([
      ["ringing", "2 need you", true, false],
      ["busy", "2 agents · planning", false, false],
      ["idle", "idle", false, false],
    ]);
    expect(quiet).toBe(0);
  });

  it("orders towers within an urgency group by newest activity, falling back to createdAt on a tie", () => {
    const at = (lastActivityAt: string) => ({ lastActivityAt });
    const all = [
      summary("old", at("2026-09-01T00:00:00Z")),
      summary("new", at("2026-09-25T00:00:00Z")),
      summary("mid", at("2026-09-10T00:00:00Z")),
      summary("busyOld", { running: 1, ...at("2026-08-01T00:00:00Z") }),
      summary("tieB", { ...at("2026-09-05T00:00:00Z"), created: "2026-01-02" }),
      summary("tieA", { ...at("2026-09-05T00:00:00Z"), created: "2026-01-01" }),
    ];
    expect(layoutScene(all, NOW).towers.map((t) => t.s.project.id)).toEqual(["busyOld", "new", "mid", "tieA", "tieB", "old"]);
  });

  it("keeps the most recently active projects when cutting to six towers", () => {
    const all = Array.from({ length: 8 }, (_, i) => summary(`p${i}`, { lastActivityAt: `2026-09-0${i + 1}T00:00:00Z` }));
    const { towers, quiet } = layoutScene(all, NOW);
    expect(towers.map((t) => t.s.project.id)).toEqual(["p7", "p6", "p5", "p4", "p3", "p2"]);
    expect(quiet).toBe(2);
  });

  it("keeps six towers and counts the rest as quiet, never hiding urgent ones", () => {
    const all = Array.from({ length: 9 }, (_, i) => summary(`p${i}`, i === 8 ? { openGates: 1 } : {}));
    const { towers, quiet } = layoutScene(all, NOW);
    expect(towers).toHaveLength(6);
    expect(towers[0]!.s.project.id).toBe("p8");
    expect(quiet).toBe(3);
  });

  it("draws a signal arc only while the upstream project is open", () => {
    const a = summary("a", { running: 1 });
    const b = summary("b", { state: "framing", after: ["a"] });
    expect(layoutScene([a, b], NOW).arcs.map((x) => x.label)).toEqual(["b waits on a"]);
    expect(subLabel(b, [a, b])).toBe("after a");
    const closed = summary("a", { state: "closed", closedAt: "2026-09-26T23:00:00Z" });
    expect(layoutScene([closed, b], NOW).arcs).toEqual([]);
    expect(subLabel(b, [closed, b])).toBe("ready to start");
  });
});

describe("layoutScene with renamed projects", () => {
  it("labels arcs and waits with display names", () => {
    const named = (s: ProjectSummary, name: string) => ({ ...s, project: { ...s.project, name } });
    const a = named(summary("a", { running: 1 }), "Alpha");
    const b = named(summary("b", { state: "framing", after: ["a"] }), "Beta");
    expect(layoutScene([a, b], NOW).arcs.map((x) => x.label)).toEqual(["Beta waits on Alpha"]);
    expect(subLabel(b, [a, b])).toBe("after Alpha");
  });
});

describe("layoutScene unit dependencies across projects", () => {
  const waits = (seq: number, projectId: string, onSeq: number) => ({ seq, on: { projectId, seq: onSeq } });

  it("draws an arc to the project a unit waits on, naming the unit", () => {
    const a = summary("a", { running: 1 });
    const b = summary("b", { unitWaits: [waits(2, "a", 3)] });
    const { arcs } = layoutScene([a, b], NOW);
    expect(arcs.map((x) => [x.from.s.project.id, x.to.s.project.id, x.label])).toEqual([["b", "a", "b waits on a/U3"]]);
  });

  it("lists several units on one arc", () => {
    const a = summary("a");
    const b = summary("b", { unitWaits: [waits(1, "a", 3), waits(2, "a", 5), waits(3, "a", 3)] });
    expect(layoutScene([a, b], NOW).arcs.map((x) => x.label)).toEqual(["b waits on a/U3, a/U5"]);
  });

  it("draws no arc when nothing is waiting, or a project is closed or not shown", () => {
    const b = summary("b", { unitWaits: [waits(1, "a", 3)] });
    expect(layoutScene([summary("a"), { ...b, unitWaits: [] }], NOW).arcs).toEqual([]);
    expect(layoutScene([b], NOW).arcs).toEqual([]);
    const closedA = summary("a", { state: "closed", closedAt: "2026-09-26T23:00:00Z" });
    expect(layoutScene([closedA, b], NOW).arcs).toEqual([]);
    const closedB = summary("b", { state: "closed", closedAt: "2026-09-26T23:00:00Z", unitWaits: [waits(1, "a", 3)] });
    expect(layoutScene([summary("a"), closedB], NOW).arcs).toEqual([]);
  });

  it("adds the unit to the project-level arc instead of drawing a second one", () => {
    const a = summary("a");
    const b = summary("b", { after: ["a"], unitWaits: [waits(1, "a", 3)] });
    const { arcs } = layoutScene([a, b], NOW);
    expect(arcs.map((x) => x.label)).toEqual(["b waits on a (a/U3)"]);
    expect(layoutScene([a, { ...b, unitWaits: [] }], NOW).arcs.map((x) => x.label)).toEqual(["b waits on a"]);
  });
});

describe("mentions and formatting", () => {
  it("maps mention tokens to pages", () => {
    expect(["kafka-diff", "kafka-diff/U3", "kafka-diff/U3.2", "kafka-diff/A7", "thread:4", "repo:jsondiff"].map(mentionHref)).toEqual([
      "/p/kafka-diff",
      "/p/kafka-diff/u/3",
      "/p/kafka-diff/u/3/2",
      "/p/kafka-diff/a/7",
      "/talk/4",
      "/repos#jsondiff",
    ]);
  });

  it("finds the mention being typed at the caret", () => {
    expect(mentionQuery("Why did @jsondiff/U", 19)).toEqual({ start: 8, query: "jsondiff/U" });
    expect(mentionQuery("mail me@host", 12)).toBeNull();
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
  });

  it("formats durations and model names", () => {
    expect([duration(54_000), duration(12 * 60_000), duration(63 * 60_000)]).toEqual(["54s", "12m", "1h 3m"]);
    expect(modelName("claude-opus-5-5")).toBe("opus-5.5");
  });

  it("dates a time by the local day, not the UTC one", () => {
    expect([clock(new Date(2026, 9, 1, 0, 13).toISOString()), clock(new Date(2026, 8, 30, 23, 59).toISOString())]).toEqual(["10-01 00:13", "09-30 23:59"]);
  });

  it("clips a long line at a word and marks the cut", () => {
    expect(clip("the three code units all edit wordstat.py, so they run in order", 40)).toBe("the three code units all edit…");
    expect(clip("short", 40)).toBe("short");
  });

  it("says what happens to a gate nobody answers", () => {
    const now = Date.parse("2026-09-27T10:00:00Z");
    const g = (defaultOption: string | null, deadline: string | null, kind = "planner") => ifUnanswered({ kind, defaultOption, deadline }, now);
    expect([
      g("sqlite", "2026-09-27T15:30:00Z"),
      g("sqlite", "2026-09-27T09:00:00Z"),
      g("sqlite", null),
      g("hold", null, "land"),
      g(null, null),
      g("seen", null, "report"),
    ]).toEqual([
      "Takes sqlite in 5h 30m if nobody answers.",
      "Taking sqlite now.",
      "Waits for you; the default is sqlite.",
      "Holds until you answer.",
      "Waits for your answer.",
      null,
    ]);
  });

  it("names each agent by the role yagura stored, falling back to the unit's type", () => {
    expect([roleOf("work"), roleOf("plan"), roleOf("work", "claude", 1, "judge"), roleOf("work", "claude", 1, "lead")]).toEqual([
      "worker",
      "project lead",
      "judge",
      "unit lead",
    ]);
    expect(["work", "plan"].map((type) => isBuild({ type }))).toEqual([true, false]);
  });
});

describe("when", () => {
  const at = (h: number, m: number, s: number, day = 2) => new Date(2026, 9, day, h, m, s).toISOString();
  it("always shows the date, and the end's date only when it is another day", () => {
    expect(when(at(12, 7, 22), at(12, 8, 35))).toBe("2 Oct 12:07:22 → 12:08:35");
    expect(when(at(23, 58, 0), at(0, 2, 0, 3), false)).toBe("2 Oct 23:58 → 3 Oct 00:02");
    expect(when(at(12, 7, 22), null)).toBe("2 Oct 12:07:22");
    expect(when(null, null)).toBe("");
  });
});

describe("lineDiff", () => {
  it("keeps common lines and marks what was removed and added, in order", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
  });
});

describe("the bell outside the page", () => {
  const gate: BellItem = {
    kind: "gate",
    id: "gate:2",
    projectId: "demo",
    unit: { seq: 2, title: "write app" },
    gate: { id: 2, kind: "land", question: "U2 is verified. Land it on app?", options: ["land", "hold"], defaultOption: "hold", deadline: null },
    request: null,
    at: "2026-10-03T09:00:00Z",
  };
  const blocked: BellItem = {
    kind: "blocked",
    id: "blocked:3",
    projectId: "demo",
    unit: { seq: 3, title: "write docs" },
    reason: null,
    attempts: 2,
    maxAttempts: 2,
    at: "x",
  };
  const proposal: BellItem = {
    kind: "proposal",
    id: "proposal:5",
    threadId: 4,
    threadTitle: "t",
    proposalId: 5,
    summary: "Two projects on lib and app",
    at: "x",
  };

  it("puts the count in the tab title only while something needs you", () => {
    expect([tabTitle(0), tabTitle(3)]).toEqual(["yagura", "(3) yagura"]);
  });

  it("finds only the items it has not shown before", () => {
    expect(newItems(new Set(["gate:2"]), [gate, blocked]).map((i) => i.id)).toEqual(["blocked:3"]);
    expect(newItems(new Set(), [])).toEqual([]);
  });

  it("says what each kind of item needs and where clicking it goes", () => {
    expect(announce(gate)).toEqual({ title: "yagura · needs your answer", body: "U2 write app: U2 is verified. Land it on app?", href: "/p/demo/u/2" });
    expect(announce(blocked)).toEqual({ title: "yagura · blocked", body: "U3 write docs: no reason recorded", href: "/p/demo/u/3" });
    expect(announce(proposal)).toEqual({ title: "yagura · proposal ready", body: "Two projects on lib and app", href: "/talk/4" });
    expect(announce({ ...gate, unit: null }).href).toBe("/gates");
  });

  it("adds a vermilion lamp to the icon only when ringing", () => {
    expect(faviconHref(true)).toContain("%23e5553a");
    expect(faviconHref(false)).not.toContain("%23e5553a");
  });
});

describe("disagreeing with code", () => {
  it("points at the selected lines with a short quote, or at the file's change when nothing is selected", () => {
    expect(codeAbout("app/main.py", { start: 3, end: 5, text: "  x = 1\n  y = 2\n" })).toEqual({
      ref: "code:app/main.py:3-5",
      about: "app/main.py:3-5 — x = 1 y = 2",
    });
    expect(codeAbout("app/main.py", { start: 7, end: 7, text: "return None" })).toEqual({ ref: "code:app/main.py:7", about: "app/main.py:7 — return None" });
    expect(codeAbout("app/main.py", null)).toEqual({ ref: "code:app/main.py", about: "app/main.py: the change to this file" });
    expect(codeAbout("a.txt", { start: 1, end: 1, text: "x".repeat(400) }).about).toHaveLength("a.txt:1 — ".length + 160);
  });
});

describe("byTime", () => {
  const items = [
    { id: "b", at: "2026-10-04T06:00:00Z" },
    { id: "a", at: "2026-10-04T05:00:00Z" },
    { id: "none", at: null },
    { id: "c", at: "2026-10-04T07:00:00Z" },
    { id: "c2", at: "2026-10-04T07:00:00Z" },
  ];
  it("sorts oldest first with an untimed item first, stable among equal times, and mirrors it for newest first", () => {
    expect(byTime(items, (x) => x.at, "oldest").map((x) => x.id)).toEqual(["none", "a", "b", "c", "c2"]);
    expect(byTime(items, (x) => x.at, "newest").map((x) => x.id)).toEqual(["c2", "c", "b", "a", "none"]);
    expect(items.map((x) => x.id)).toEqual(["b", "a", "none", "c", "c2"]);
  });
});

describe("role glyphs", () => {
  it("gives every role that has a pull request emoji a dashboard icon, so the two never drift apart", () => {
    const iconed = new Set(Object.keys(ICONS));
    expect(Object.keys(AGENT_EMOJI).filter((role) => !iconed.has(role))).toEqual([]);
  });
  it("covers the roles people see today and the decided new names", () => {
    for (const role of [
      "planner",
      "worker",
      "verifier",
      "reviewer",
      "review triage",
      "manager",
      "rebase",
      "investigator",
      "pack writer",
      "project lead",
      "unit lead",
      "arbiter",
    ])
      expect(AGENT_EMOJI[role], role).toBeTruthy();
  });
});

describe("elsewhereAfter", () => {
  it("names the other projects' units a unit comes after, with those that merged or dropped said so", () => {
    const u = unit({ id: 2 as never, seq: 2 });
    const d = detail([u], {
      elsewhere: [
        { unitId: 2, name: "lib/U3", state: "building" },
        { unitId: 2, name: "api/U1", state: "merged" },
        { unitId: 9, name: "lib/U4", state: "waiting" },
      ],
    } as never);
    expect(elsewhereAfter(d, u)).toBe("after lib/U3, api/U1 (merged)");
    expect(elsewhereAfter(d, unit({ id: 5 as never, seq: 5 }))).toBeNull();
  });
});

describe("depLine", () => {
  const dep = { unitId: 2, dependsOn: 1 };
  const base = (a: Partial<UnitView>, b: Partial<UnitView>, over: Partial<ProjectDetail> = {}) =>
    detail([unit({ id: 1 as never, seq: 1, ...a }), unit({ id: 2 as never, seq: 2, ...b })], over);
  it("moves only while the later unit is really waiting, and shows who the wait is on", () => {
    expect(depLine(base({ state: "ready" }, { state: "waiting" }, { waiting: [{ unitId: 2, reason: "x" }] as never }), dep)).toEqual({
      tone: "amber",
      moving: true,
      label: "U2 waits for U1 to merge",
    });
    const gated = base(
      { state: "ready" },
      { state: "waiting" },
      { waiting: [{ unitId: 2, reason: "x" }] as never, gates: [{ id: 1, unitId: 1, state: "open", kind: "land", options: [] }] as never },
    );
    expect(depLine(gated, dep)).toEqual({ tone: "bell", moving: true, label: "U2 waits for U1 to merge, and U1 waits for you" });
  });
  it("stays still when nothing waits, goes quiet when the earlier unit merged, and notes a dropped one", () => {
    expect(depLine(base({ state: "building" }, { state: "building" }), dep)).toEqual({ tone: "amber", moving: false, label: "U2 comes after U1" });
    expect(depLine(base({ state: "merged" }, { state: "waiting" }), dep)).toEqual({ tone: "pine", moving: false, label: "U2 comes after U1 (merged)" });
    expect(depLine(base({ state: "dropped" }, { state: "waiting" }), dep)).toMatchObject({ tone: "muted", moving: false });
  });
});

describe("atEnd", () => {
  it("follows the conversation at the end and within the slack, not once the reader scrolled up", () => {
    expect(atEnd({ scrollY: 1000, viewport: 800, height: 1800 })).toBe(true);
    expect(atEnd({ scrollY: 930, viewport: 800, height: 1800 })).toBe(true);
    expect(atEnd({ scrollY: 900, viewport: 800, height: 1800 })).toBe(false);
    expect(atEnd({ scrollY: 0, viewport: 800, height: 600 })).toBe(true);
  });
});

describe("the browser bundle", () => {
  it("takes only types from @yagura/core's main entry; values come from @yagura/core/domain, which imports nothing", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = new URL("..", import.meta.url).pathname;
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"));
    const offenders = files.filter((f) => /^import (?!type )[^;]*from "@yagura\/core";/m.test(readFileSync(join(root, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("the unit page's proof row", () => {
  const row = (over: Partial<Parameters<typeof proofLine>[0]> = {}) => ({
    page: "orders-api",
    isNew: false,
    lines: 3,
    status: "held" as const,
    failsOnBase: false,
    runs: [
      { id: 12, attemptNo: 1, agentNo: 2, role: "worker" as const, at: "head" as const, exit: 0, timedOut: false },
      { id: 15, attemptNo: 2, agentNo: 3, role: "judge" as const, at: "head" as const, exit: 0, timedOut: false },
    ],
    ...over,
  });

  it("says a page held, with the judge's runs and the lines it covers", () => {
    expect(proofLine(row())).toEqual({ tone: "pine", text: "judge ran it · held", runs: "3 lines · run:15 · 1 by the worker" });
  });

  it("says a new page failed on the base and passes on the head", () => {
    const r = row({
      isNew: true,
      lines: 1,
      failsOnBase: true,
      runs: [{ id: 17, attemptNo: 2, agentNo: 3, role: "judge", at: "base", exit: 1, timedOut: false }],
    });
    expect(proofLine(r)).toEqual({ tone: "pine", text: "fails on base · passes on head", runs: "1 line · run:17 (base)" });
  });

  it("raises a page the judge never ran, and a new page that did not fail on the base", () => {
    expect(proofLine(row({ status: "missing", runs: [] }))).toMatchObject({ tone: "bell", text: "the judge ran nothing for it" });
    expect(proofLine(row({ status: "failed", isNew: true, failsOnBase: false }))).toMatchObject({ tone: "bell", text: "did not fail on the base" });
    expect(proofLine(row({ status: "pending", runs: [] }))).toMatchObject({ tone: "muted", text: "not judged yet" });
  });
});

describe("the repo row's upkeep message", () => {
  it("says it started, where, or why it did not", () => {
    expect(upkeepMessage({ asked: true, hasGuide: true, project: "shop4" })).toEqual({
      tone: "lamp",
      text: "Asked. A guide upkeep is added to shop4 within a few seconds.",
    });
    expect(upkeepMessage({ asked: true, hasGuide: true, project: null })).toMatchObject({ tone: "bell", text: expect.stringContaining("No active project") });
    expect(upkeepMessage({ asked: false, hasGuide: false, project: null })).toMatchObject({
      tone: "bell",
      text: expect.stringContaining("no verification guide yet"),
    });
  });
});

describe("links in a timeline entry", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(Inline, { text }));

  it("makes a [text](https://…) link open in a new tab, next to code and bold", () => {
    expect(
      html(
        "Pushed [yagura/rakko/u1](https://github.com/ultish/rakko/tree/yagura/rakko/u1) and opened [PR #22](https://github.com/ultish/rakko/pull/22) as `draft`.",
      ),
    ).toBe(
      'Pushed <a href="https://github.com/ultish/rakko/tree/yagura/rakko/u1" target="_blank" rel="noreferrer noopener">yagura/rakko/u1</a> and opened <a href="https://github.com/ultish/rakko/pull/22" target="_blank" rel="noreferrer noopener">PR #22</a> as <code>draft</code>.',
    );
  });

  it("does not link anything but http and https", () => {
    expect(html("[click](javascript:alert(1)) and [file](file:///etc/passwd)")).not.toContain("<a ");
  });
});

describe("tour", () => {
  it("points at header items that exist, and shows once", async () => {
    const { TOUR_STEPS, TOUR_SEEN_KEY, tourSeen, markTourSeen } = await import("./tour");
    const targets = TOUR_STEPS.flatMap((s) => (typeof s.element === "string" ? [s.element] : []));
    expect(targets).toEqual([
      '[data-tour="repos"]',
      '[data-tour="environments"]',
      '[data-tour="projects"]',
      '[data-tour="talk"]',
      '[data-tour="gates"]',
      '[data-tour="help"]',
    ]);
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(tourSeen(storage)).toBe(false);
    markTourSeen(storage);
    expect(store.has(TOUR_SEEN_KEY)).toBe(true);
    expect(tourSeen(storage)).toBe(true);
  });
});

describe("tour on a narrow screen", () => {
  it("keeps every step, and shows the ones whose target is hidden as a centred note that says where it is", async () => {
    const { TOUR_STEPS, stepsFor } = await import("./tour");
    const all = stepsFor(() => true);
    expect(all).toEqual(TOUR_STEPS);
    const hidden = stepsFor((selector) => selector === '[data-tour="gates"]');
    expect(hidden).toHaveLength(TOUR_STEPS.length);
    expect(hidden.filter((s) => s.element).map((s) => s.element)).toEqual(['[data-tour="gates"]']);
    const repos = hidden.find((s) => s.popover?.title === "1. Add your repos")!;
    expect(repos.element).toBeUndefined();
    expect(repos.popover?.description).toMatch(/Paste a git URL.*It is in the menu at the top\.$/);
  });
});

describe("list settings", () => {
  it("take names separated by spaces, commas, or both", async () => {
    const { settingParsed } = await import("./setting-text");
    const parsed = (_: unknown, text: string) => settingParsed([], text);
    const list = null;
    expect(parsed(list, "ultish alice")).toEqual(["ultish", "alice"]);
    expect(parsed(list, "ultish,alice")).toEqual(["ultish", "alice"]);
    expect(parsed(list, " ultish, alice ,bob ")).toEqual(["ultish", "alice", "bob"]);
    expect(parsed(list, "")).toEqual([]);
  });
});

describe("settings lists", () => {
  const mk = (key: string, group: string, extra: object = {}) => ({ key, title: key.toUpperCase(), help: `about ${key}`, group, ...extra });
  const all = [mk("a", "One"), mk("b", "One", { advanced: true }), mk("c", "Two", { example: "ultish alice" })];

  it("gathers settings by group in order, with the rarely changed ones apart", async () => {
    const { groupSettings } = await import("./setting-groups");
    expect(groupSettings(all).map((g) => [g.title, g.main.map((s) => s.key), g.advanced.map((s) => s.key)])).toEqual([
      ["One", ["a"], ["b"]],
      ["Two", ["c"], []],
    ]);
  });

  it("filters on every word, across title, help, key, example and group", async () => {
    const { filterSettings } = await import("./setting-groups");
    expect(filterSettings(all, "")).toHaveLength(3);
    expect(filterSettings(all, "alice").map((s) => s.key)).toEqual(["c"]);
    expect(filterSettings(all, "about two").map((s) => s.key)).toEqual(["c"]);
    expect(filterSettings(all, "about nothing")).toEqual([]);
    expect(filterSettings(all, "one about").map((s) => s.key)).toEqual(["a", "b"]);
  });

  it("types a list with spaces in its entries one per line", async () => {
    const { settingParsed, settingShown } = await import("./setting-text");
    const tools = ["Bash(yagura show:*)", "Skill"];
    expect(settingShown(tools, true)).toBe("Bash(yagura show:*)\nSkill");
    expect(settingParsed([], "Bash(yagura show:*)\n Skill \n", true)).toEqual(tools);
  });

  it("shows timebox seconds as minutes and saves minutes as seconds", async () => {
    const { settingShown, settingParsed, settingUnit } = await import("./setting-text");
    for (const key of ["plan", "work", "judge", "doctor", "watchman"]) expect(settingUnit(`timebox.${key}_seconds`)).toBe("minutes");
    expect(settingUnit("max_parallel_agents")).toBeNull();
    const k = "timebox.work_seconds";
    expect(settingShown(900, false, k)).toBe("15");
    expect(settingShown(1800, false, k)).toBe("30");
    expect(settingShown(90, false, k)).toBe("1.5");
    expect(settingParsed(1800, "20", false, k)).toBe(1200);
    expect(settingParsed(1800, "1.5", false, k)).toBe(90);
    expect(settingParsed(1800, " 15 ", false, k)).toBe(900);
    expect(settingParsed(1800, "20", false)).toBe(20);
    for (const bad of ["0", "-3", "abc", "", "1e999", "NaN"]) expect(() => settingParsed(1800, bad, false, k)).toThrow();
  });
});

describe("what a proposal started", () => {
  it("reads the units and projects an applied proposal made", async () => {
    const { startedBy, hasStarted } = await import("./proposal-result");
    const s = startedBy({ repos: [], environments: ["local"], projects: ["demo"], units: { rakko: ["U2", "U5"], demo: ["U1"] } });
    expect(s.units).toEqual([
      { project: "rakko", seq: 2 },
      { project: "rakko", seq: 5 },
      { project: "demo", seq: 1 },
    ]);
    expect(s.projects).toEqual(["demo"]);
    expect(hasStarted(s)).toBe(true);
  });

  it("copes with a missing or odd result", async () => {
    const { startedBy, hasStarted } = await import("./proposal-result");
    for (const r of [null, undefined, "x", { units: "no" }, { units: { p: ["nope"] } }]) expect(hasStarted(startedBy(r))).toBe(false);
  });
});

describe("environment choices", () => {
  it("reads the environments from the API's rows, and always offers the current one", async () => {
    const { environmentChoices } = await import("./environment-choices");
    const rows = [{ environment: { id: "differ", name: "differ" } }, { environment: { id: "local", name: "This machine" } }];
    expect(environmentChoices(rows, "local")).toEqual([
      { id: "differ", label: "differ" },
      { id: "local", label: "This machine (local)" },
    ]);
    expect(environmentChoices(rows, "gone").at(-1)).toEqual({ id: "gone", label: "gone (not found)" });
    expect(environmentChoices([], null)).toEqual([]);
  });
});

describe("a project's status line", () => {
  const base = { project: { id: "p", state: "active", andonReason: null, closedAt: null, after: [] }, running: 0, planning: false, openGates: 0, blocked: 0 };
  const status = async (over: object) => {
    const { projectStatus } = await import("./project-status");
    return projectStatus({ ...base, ...over } as never);
  };

  it("says what needs you, with the right grammar, before anything else", async () => {
    expect(await status({ openGates: 1 })).toEqual({ text: "1 needs you", tone: "bell" });
    expect(await status({ openGates: 1, blocked: 2, running: 3 })).toEqual({ text: "3 need you", tone: "bell" });
    expect(await status({ project: { ...base.project, andonReason: "bad deploy" } })).toEqual({ text: "Andon: bad deploy", tone: "bell" });
  });

  it("is amber only while agents work, and quiet otherwise", async () => {
    expect(await status({ running: 1 })).toEqual({ text: "1 agent at work", tone: "lamp" });
    expect(await status({ running: 2, planning: true })).toEqual({ text: "2 agents at work, planning", tone: "lamp" });
    expect(await status({})).toEqual({ text: "Idle", tone: "muted" });
    expect(await status({ project: { ...base.project, state: "framing", after: ["a", "b"] } })).toEqual({ text: "Starts after a, b", tone: "muted" });
  });
});
