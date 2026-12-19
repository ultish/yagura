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
let closed: number[];
let threadsUnavailable: boolean;
vi.stubGlobal("fetch", async (path: string) => ({
  ok: path !== "/api/threads" || !threadsUnavailable,
  status: path === "/api/threads" && threadsUnavailable ? 503 : 200,
  json: async () =>
    path === "/api/threads"
      ? [...threads, 99].map((id) => ({ id, state: closed.includes(id) || id === 99 ? "closed" : "open" }))
      : { ...detail, project: { ...detail.project, id: path.split("/").at(-1) } },
}));

const { Project } = await import("./Project");

let host: HTMLElement;
let root: Root | undefined;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const hrefs = (el: Element) => [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
const conversations = () => host.querySelector("nav[aria-label=Conversations]")!;
const pages = () => host.querySelector("nav[aria-label='Project pages']")!;

async function mount(id: string) {
  if (root) act(() => root!.unmount());
  root = createRoot(host);
  await act(async () => root!.render(createElement(Project, { id })));
  await flush();
}

beforeEach(async () => {
  closed = [];
  threadsUnavailable = false;
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
  host = document.body.appendChild(document.createElement("div"));
  await mount("yagura");
});
afterEach(() => {
  act(() => root!.unmount());
  root = undefined;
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

it("paginates open threads and remembers closed threads independently for each project", async () => {
  closed = [72, 28];
  await mount("yagura");
  const button = (label: string) => [...conversations().querySelectorAll("button")].find((b) => b.textContent === label);
  expect(hrefs(conversations())).toEqual(["/talk/71", "/talk/70", "/talk/69", "/talk/68", "/talk/67", "/talk/66"]);
  expect(button("Closed (2)")?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => button("show all 43")!.click());
  expect(hrefs(conversations())).toHaveLength(43);
  expect(hrefs(conversations())).not.toContain("/talk/72");
  await act(async () => button("Closed (2)")!.click());
  expect(hrefs(conversations())).toContain("/talk/72");
  expect(hrefs(conversations())).toContain("/talk/28");
  expect(hrefs(conversations())).not.toContain("/talk/99");

  await mount("other");
  expect(hrefs(conversations())).not.toContain("/talk/72");
  await mount("yagura");
  expect(hrefs(conversations())).toContain("/talk/72");
});

it("keeps project conversation links and pagination when the global thread list is unavailable", async () => {
  threadsUnavailable = true;
  await mount("yagura");
  expect(conversations()).not.toBeNull();
  expect(hrefs(conversations())).toEqual(["/talk/72", "/talk/71", "/talk/70", "/talk/69", "/talk/68", "/talk/67"]);
  const more = [...conversations().querySelectorAll("button")].find((b) => b.textContent === "show all 45")!;
  await act(async () => more.click());
  expect(hrefs(conversations())).toHaveLength(45);
  expect(hrefs(conversations())).toContain("/talk/28");
});
