// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Agent } from "./Agent";
import { Agents } from "./Agents";
import { Gates } from "./Gates";
import { Home } from "./Home";
import { Project } from "./Project";
import { Projects } from "./Projects";
import { Unit } from "./Unit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

const summary = (id: string, state: string, closedAt: string | null = null) => ({
  project: { id, name: id, state, goal: "Goal", after: [], mergePolicy: "manual", closedAt },
  workCounts: {},
  running: 0,
  planning: false,
  maxInFlight: 2,
  openGates: 0,
  blocked: 0,
  lastActivityAt: "2026-09-27T00:00:00Z",
  costUsd: 0,
});
const unit = (seq: number, state: string) => ({ id: seq, seq, type: "work", state, title: `Unit ${seq}`, attempts: [], maxAttempts: 2 });
const detail = {
  project: { ...summary("live", "active").project, predicate: "Done", refs: [] },
  repos: [],
  units: [unit(1, "ready"), unit(2, "merged"), unit(3, "dropped")],
  deps: [],
  gates: [],
  waiting: [],
  threads: [],
  skills: [],
  maxInFlight: 2,
  costUsd: 0,
};

let projects: ReturnType<typeof summary>[];
let host: HTMLElement;
let root: Root | undefined;
const heading = (title: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === title);
const link = (href: string, scope: ParentNode = host) => scope.querySelector(`a[href="${href}"]`);
const toggle = (title: string) => act(async () => heading(title)!.click());

async function mount(page: ReactNode) {
  if (root) act(() => root!.unmount());
  root = createRoot(host);
  await act(async () => root!.render(page));
}

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
  projects = [summary("live", "active"), summary("recent", "closed", new Date().toISOString()), summary("old", "closed", "2020-01-01")];
  vi.stubGlobal("fetch", async (path: string) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (path === "/api/projects") return projects;
      if (path === "/api/projects/live") return detail;
      if (path === "/api/attempts/1/log") return { lines: [], next: 0 };
      if (path === "/api/attempts/1") {
        const attempt = (id: number, state: string) => ({ id, state, agentNo: id, n: id, missingSkills: [], pluginVersions: {}, skills: [], contextPeak: 0 });
        const current = attempt(1, "handed_off");
        return {
          attempt: current,
          unit: {
            ...unit(1, "running"),
            projectId: "live",
            notes: [],
            attempts: [current, attempt(2, "stopped"), attempt(3, "running"), attempt(4, "queued")],
          },
          project: { id: "live" },
          runs: [],
          kept: [],
          timeboxSeconds: 60,
          contextWindow: 1000,
        };
      }
      if (path === "/api/agents?recent=50") {
        const attempt = (id: number, state: string) => ({
          id,
          state,
          agentNo: id,
          missingSkills: [],
          costUsd: 0,
          unit: { id, seq: id, type: "work", title: `Unit ${id}`, projectId: "live" },
        });
        return {
          attempts: [attempt(3, "queued"), attempt(2, "running"), attempt(1, "handed_off")],
          watchman: [],
          caps: { running: 1, maxParallelAgents: 2 },
        };
      }
      if (path === "/api/agents?recent=0") return { attempts: [], caps: { running: 0, maxParallelAgents: 2 } };
      if (path === "/api/inbox") {
        return {
          waiting: [],
          resolved: [{ id: "answer", projectId: "live", state: "answered", question: "Pick a release", answer: "Stable", unit: { seq: 4 } }],
        };
      }
      return [];
    },
  }));
  host = document.body.appendChild(document.createElement("div"));
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host.remove();
});

it("groups closed projects on the projects list and home, with independent preferences across remounts", async () => {
  for (const page of [<Projects />, <Home />]) {
    await mount(page);
    expect(link("/p/live")).not.toBeNull();
    expect(link("/p/recent")).toBeNull();
    expect(link("/p/old")).toBeNull();
    expect(heading("Closed (2)")?.getAttribute("aria-expanded")).toBe("false");
    await toggle("Closed (2)");
    expect(link("/p/recent")).not.toBeNull();
    expect(link("/p/old")).not.toBeNull();
    await mount(page);
    expect(heading("Closed (2)")?.getAttribute("aria-expanded")).toBe("true");
    expect(link("/p/old")).not.toBeNull();
  }

  await toggle("Closed (2)");
  await mount(<Home />);
  expect(link("/p/old")).toBeNull();
  await mount(<Projects />);
  expect(link("/p/old")).not.toBeNull();
});

it("omits the closed heading on both project lists when every project is open", async () => {
  projects = [summary("live", "active")];
  for (const page of [<Projects />, <Home />]) {
    await mount(page);
    expect(link("/p/live")).not.toBeNull();
    expect(host.textContent).not.toMatch(/Closed \(\d+\)/);
  }
});

it("keeps active unit rows visible and remembers the merged and dropped groups independently", async () => {
  const page = <Project id="live" />;
  await mount(page);
  const row = (seq: number) => link(`/p/live/u/${seq}`, host.querySelector("main > section:last-of-type")!);
  expect(row(1)).not.toBeNull();
  expect(row(2)).toBeNull();
  expect(row(3)).toBeNull();
  expect(heading("Merged (1)")?.getAttribute("aria-expanded")).toBe("false");
  expect(heading("Dropped (1)")?.getAttribute("aria-expanded")).toBe("false");
  await toggle("Merged (1)");
  await mount(page);
  expect(row(2)).not.toBeNull();
  expect(row(3)).toBeNull();
  await toggle("Dropped (1)");
  expect(row(3)).not.toBeNull();
});

it("keeps recently resolved gates in a counted disclosure", async () => {
  await mount(<Gates />);
  expect(heading("Resolved recently (1)")?.getAttribute("aria-expanded")).toBe("false");
  expect(link("/p/live/u/4")).toBeNull();
  await toggle("Resolved recently (1)");
  expect(link("/p/live/u/4")).not.toBeNull();
});

it("shows queued and running attempts while Recent counts only finished attempts", async () => {
  await mount(<Agents />);
  expect(link("/a/3")).not.toBeNull();
  expect(link("/a/3")!.closest("tr")!.textContent).toContain("Queued");
  expect(link("/a/2")).not.toBeNull();
  expect(link("/a/1")).toBeNull();
  expect(heading("Recent (1)")?.getAttribute("aria-expanded")).toBe("false");
  await toggle("Recent (1)");
  expect(link("/a/1")).not.toBeNull();
  expect(host.querySelectorAll('a[href="/a/3"]')).toHaveLength(1);
});

it("keeps the current and active agents visible in the agent sidebar and remembers finished attempts", async () => {
  const page = <Agent attemptId={1} />;
  await mount(page);
  const sidebar = () => host.querySelector("aside")!;
  expect(sidebar().textContent).toContain("A1 · handed_off (this one)");
  expect(link("/a/3", sidebar())).not.toBeNull();
  expect(link("/a/4", sidebar())).not.toBeNull();
  expect(heading("Finished (1)")?.getAttribute("aria-expanded")).toBe("false");
  expect(link("/a/2", sidebar())).toBeNull();
  await toggle("Finished (1)");
  await mount(page);
  expect(link("/a/2", sidebar())).not.toBeNull();
});

it("keeps active attempts visible on the unit Agents tab and remembers finished attempts for each unit", async () => {
  const attempt = (attemptId: number, state: string, outcome: string, startedAt: string | null) => ({
    attemptId,
    state,
    outcome,
    startedAt,
    agentNo: attemptId,
    role: "Worker",
    counted: outcome === "done",
    costUsd: 0,
    contextPeak: 0,
  });
  const attempts = [
    attempt(4, "stopped", "stopped", "2026-09-27T00:04:00Z"),
    attempt(3, "handed_off", "done", "2026-09-27T00:03:00Z"),
    { ...attempt(2, "running", "changes", "2026-09-27T00:02:00Z"), role: "Judge", endedAt: null },
    attempt(1, "queued", "queued", null),
  ];
  vi.stubGlobal("fetch", async (path: string) => {
    const seq = Number(/units\/(\d+)\/story/.exec(path)?.[1]);
    return Response.json({
      projectId: "live",
      unit: { ...unit(seq, "building"), goal: "Build the unit", acceptance: [], context: [] },
      now: { headline: "Building", detail: [] },
      agents: seq === 3 ? attempts.slice(2) : attempts,
      entries: [],
      notes: [],
      gates: [],
      dependencies: [],
      proof: [],
      costUsd: 0,
      running: null,
    });
  });
  const originalUrl = location.href;
  const show = async (seq: number) => {
    history.replaceState(null, "", `/p/live/u/${seq}?tab=agents`);
    await mount(<Unit projectId="live" seq={seq} />);
  };
  const attemptsShown = () => [...host.querySelectorAll('a[href^="/a/"]:not([hidden] a)')].map((a) => a.getAttribute("href"));
  try {
    await show(1);
    expect(attemptsShown()).toEqual(["/a/1", "/a/2"]);
    const judge = link("/a/2")!.closest("tr")!;
    expect(judge.textContent).toContain("Judge");
    expect(judge.querySelector('[data-label="Outcome"]')?.textContent).toBe("changes");
    expect(heading("Finished (2)")?.getAttribute("aria-expanded")).toBe("false");
    await toggle("Finished (2)");
    expect(attemptsShown()).toEqual(["/a/1", "/a/2", "/a/3", "/a/4"]);
    await toggle("Oldest first ↑");
    expect(attemptsShown()).toEqual(["/a/2", "/a/1", "/a/4", "/a/3"]);
    await show(1);
    expect(heading("Finished (2)")?.getAttribute("aria-expanded")).toBe("true");
    expect(attemptsShown()).toEqual(["/a/2", "/a/1", "/a/4", "/a/3"]);
    await show(2);
    expect(heading("Finished (2)")?.getAttribute("aria-expanded")).toBe("false");
    await show(3);
    expect(host.textContent).not.toContain("Finished (");
    expect(attemptsShown()).toEqual(["/a/2", "/a/1"]);
  } finally {
    history.replaceState(null, "", originalUrl);
  }
});
