// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
Element.prototype.scrollTo = () => {};

const threads = Array.from({ length: 45 }, (_, i) => i + 28);
const detail = {
  project: { id: "yagura", goal: "g", predicate: "p", state: "active", mergePolicy: "auto", refs: [], after: [], environmentId: null, andonReason: null },
  repos: [],
  units: [],
  deps: [],
  gates: [],
  waiting: [],
  threads,
  originThreadId: null,
  skills: [],
  maxInFlight: 2,
  costUsd: 0,
  budgetUsd: null,
  planning: false,
  summary: null,
};
vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, json: async () => detail }));

const { Project } = await import("./Project");

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const hrefs = (el: Element) => [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
const conversations = () => host.querySelector("nav[aria-label=Conversations]")!;
const pages = () => host.querySelector("nav[aria-label='Project pages']")!;

beforeEach(async () => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(Project, { id: "yagura" })));
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("project header links", () => {
  it("keeps spec, graph and prompts in their own nav, apart from the conversations", () => {
    expect(hrefs(pages())).toEqual(["/p/yagura/spec", "/p/yagura/graph", "/p/yagura/prompts"]);
    expect(conversations().querySelector("a[href$='/spec'], a[href$='/graph'], a[href$='/prompts']")).toBeNull();
    expect(pages().contains(conversations())).toBe(false);
  });

  it("shows only the latest six of 45 threads until expanded, then every one", async () => {
    expect(hrefs(conversations())).toEqual(["/talk/72", "/talk/71", "/talk/70", "/talk/69", "/talk/68", "/talk/67"]);
    const more = [...conversations().querySelectorAll("button")].find((b) => b.textContent === "show all 45")!;
    await act(async () => more.click());
    expect(hrefs(conversations())).toEqual(threads.toReversed().map((t) => `/talk/${t}`));
    const less = [...conversations().querySelectorAll("button")].find((b) => b.textContent === "show latest 6")!;
    await act(async () => less.click());
    expect(hrefs(conversations())).toHaveLength(6);
  });

  it("opens in a new tab on middle-click: links are real anchors with hrefs", () => {
    const links = [...host.querySelectorAll("nav a")];
    expect(links.length).toBe(9);
    for (const a of links) expect(a.getAttribute("href")).toMatch(/^\//);
  });
});
