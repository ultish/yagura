// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDetail } from "../api";
import { Inline } from "../lib/markdown";
import { Beacons } from "../scene/Beacons";
import { Project } from "../pages/Project";
import { Row } from "./rows";
import { readFileSync } from "node:fs";

const page = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  useApi: (path: string | null) => ({ data: path === "/api/projects/p" ? page.data : null, error: null, reload: () => {} }),
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  history.replaceState(null, "", "/p/p");
  window.scrollTo = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: ReactNode) => act(() => root.render(node));
const link = (href: string) => [...host.querySelectorAll(`a[href="${href}"]`)];
const here = () => location.pathname + location.search;
// Says whether the app took the click for itself; a click it leaves alone is the browser's, which is what opens a new tab.
function click(el: Element, init: MouseEventInit = {}): boolean {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  let taken = false;
  const after = (ev: Event) => {
    taken = ev.defaultPrevented;
    ev.preventDefault();
  };
  window.addEventListener("click", after, { once: true });
  act(() => void el.dispatchEvent(e));
  return taken;
}

function followsLikeALink(a: Element, to: string) {
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
    expect(click(a, modifier)).toBe(false);
    expect(here()).toBe("/p/p");
  }
  expect(click(a)).toBe(true);
  expect(here()).toBe(to);
  history.replaceState(null, "", "/p/p");
}

describe("a row's title", () => {
  it("is a link to the row's page, beside the title's own links and never around them", () => {
    render(createElement(Row, { seq: "U1", to: "/p/p/u/1", goal: createElement(Inline, { text: "Follow @other/U2 up" }) }));
    const [title, ...more] = link("/p/p/u/1");
    expect(more).toEqual([]);
    expect(title!.closest(".goal")!.textContent).toBe("Follow @other/U2 up");
    followsLikeALink(title!, "/p/p/u/1");
    click(link("/p/other/u/2")[0]!);
    expect(here()).toBe("/p/other/u/2");
    expect(host.querySelector("a a")).toBeNull();
  });

  it("is plain text when the row goes nowhere", () => {
    render(createElement(Row, { seq: "project", goal: "A question" }));
    expect(host.querySelector("a")).toBeNull();
  });
});

describe("the beacon diagram", () => {
  const unit = (id: number, state: string, attempts: object[] = []) => ({
    id,
    seq: id,
    type: "work",
    after: [],
    state,
    repoId: "r",
    title: `Unit ${id}`,
    attempts,
  });
  const d = {
    project: { id: "p" },
    repos: [{ id: "r", defaultBranch: "main" }],
    units: [unit(1, "running", [{ id: 7, role: "worker", state: "running", startedAt: "2026-01-01T00:00:00Z" }]), unit(2, "waiting")],
    deps: [{ unitId: 2, dependsOn: 1 }],
    gates: [],
    waiting: [],
    elsewhere: [],
    lastLanded: null,
    lastActivityAt: "2026-09-27T00:00:00Z",
  } as unknown as ProjectDetail;

  it("links each unit label, each stage that goes somewhere, and each dependency line", () => {
    render(createElement(Beacons, { d, now: 0 }));
    const hrefs = [...host.querySelectorAll("svg a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/p/p/u/1", "/p/p/u/1", "/a/7", "/p/p/u/2", "/p/p/u/2", "/p/p/u/2?tab=deps"]);
    for (const a of host.querySelectorAll("svg a")) {
      expect(a.namespaceURI).toBe("http://www.w3.org/2000/svg");
      followsLikeALink(a, a.getAttribute("href")!);
    }
    expect(host.querySelector("a a")).toBeNull();
  });
});

describe("the beacon diagram's pulse", () => {
  const worker = { id: 7, role: "worker", state: "running", startedAt: "2026-01-01T00:00:00Z" };
  const diagram = (units: object[]) =>
    ({
      project: { id: "p" },
      repos: [{ id: "r", defaultBranch: "main" }],
      units,
      deps: [],
      gates: [],
      waiting: [],
      elsewhere: [],
      lastLanded: null,
      lastActivityAt: "2026-09-27T00:00:00Z",
    }) as unknown as ProjectDetail;
  const unit = (id: number, state: string, attempts: object[] = []) => ({
    id,
    seq: id,
    type: "work",
    after: [],
    state,
    repoId: "r",
    title: `Unit ${id}`,
    attempts,
  });

  it("rings the beacon of a unit that is being worked on, and no other", () => {
    render(
      createElement(Beacons, {
        d: diagram([unit(1, "building", [worker]), unit(2, "waiting"), unit(3, "merged", [{ ...worker, id: 8, state: "succeeded" }])]),
        now: 0,
      }),
    );
    expect(host.querySelectorAll("circle.statemap-pulse")).toHaveLength(1);
  });

  it("stops under reduced motion, like the unit page's pulse", () => {
    const css = readFileSync("src/theme.css", "utf8");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced.slice(0, reduced.indexOf("}")).includes(".statemap-pulse")).toBe(true);
  });
});

describe("the project page", () => {
  it("links a running unit's Watch action to its agent run", () => {
    const running = { id: 7, role: "worker", state: "running", model: null, skills: [], contextPeak: 0, branch: null, startedAt: "2026-01-01T00:00:00Z" };
    page.data = {
      project: { id: "p", state: "active", goal: "g", predicate: "d", refs: [], after: [], mergePolicy: "auto", andonReason: null, environmentId: null },
      repos: [{ id: "r", defaultBranch: "main" }],
      units: [{ id: 1, seq: 1, type: "work", state: "building", repoId: "r", title: "Unit 1", attempts: [running], maxAttempts: 2 }],
      deps: [],
      gates: [],
      waiting: [],
      elsewhere: [],
      threads: [],
      skills: [],
      lastLanded: null,
      lastActivityAt: "2026-09-27T00:00:00Z",
      maxInFlight: 1,
      costUsd: 0,
      budgetUsd: null,
      summary: null,
    };
    render(createElement(Project, { id: "p" }));
    const watch = [...host.querySelectorAll(".actions a")].find((a) => a.textContent === "Watch")!;
    expect(watch.getAttribute("href")).toBe("/a/7");
    followsLikeALink(watch, "/a/7");
  });
});
