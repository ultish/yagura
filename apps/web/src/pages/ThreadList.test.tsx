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
HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close = function () {
  this.removeAttribute("open");
};

const { Talk } = await import("./Talk");

let states: Record<number, "open" | "closed">;
let posts: string[];
vi.stubGlobal("fetch", async (path: string, init: { method: string; body?: string }) => {
  let json: unknown = [];
  const m = path.match(/^\/api\/threads\/(\d+)\/state$/);
  if (m && init.method === "POST") {
    states[Number(m[1])] = JSON.parse(init.body!).state;
    posts.push(`${m[1]}:${states[Number(m[1])]}`);
    json = {};
  } else if (path === "/api/threads")
    json = Object.entries(states).map(([id, state]) => ({ id: Number(id), title: `Thread ${id}`, state, projects: [], busy: false }));
  else if (path === "/api/threads/1")
    json = {
      thread: { id: 1, title: "Thread 1", state: states[1], autonomy: "propose", projects: [] },
      busy: false,
      turnId: null,
      projects: [],
      messages: [],
      decisions: [],
      questions: [],
      proposals: [],
      session: null,
      sessionStarts: [],
      queued: [],
    };
  return { ok: true, status: 200, json: async () => json };
});

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const nav = () => host.querySelector("nav[aria-label=Conversations]")!;
const box = (title: string) => nav().querySelector<HTMLInputElement>(`input[type=checkbox][aria-label="Select ${title}"]`)!;
const selectAll = () => nav().querySelector<HTMLInputElement>("input[type=checkbox][aria-label='Select all open']")!;
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);
const click = async (el: Element | undefined) => {
  await act(async () => (el as HTMLElement).click());
  await flush();
};

beforeEach(async () => {
  states = { 1: "open", 2: "open", 3: "open", 4: "closed" };
  posts = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(Talk, { threadId: 1 })));
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("closing conversations in bulk", () => {
  it("closes only the two checked threads and leaves the list updated", async () => {
    expect(button("Close selected")).toBeUndefined();
    await click(box("Thread 2"));
    await click(box("Thread 3"));
    await click(button("Close selected"));
    expect(states).toEqual({ 1: "open", 2: "closed", 3: "closed", 4: "closed" });
    expect(nav().textContent).toContain("OPEN · 1");
    expect(nav().textContent).toContain("CLOSED · 3");
    expect(button("Close selected")).toBeUndefined();
  });

  it("select-all checks every open thread and Close selected closes them all", async () => {
    await click(selectAll());
    for (const t of ["Thread 1", "Thread 2", "Thread 3"]) expect(box(t).checked).toBe(true);
    expect(nav().querySelector("input[aria-label='Select Thread 4']")).toBeNull();
    await click(button("Close selected"));
    expect(states).toEqual({ 1: "closed", 2: "closed", 3: "closed", 4: "closed" });
    expect(posts.sort()).toEqual(["1:closed", "2:closed", "3:closed"]);
  });

  it("Close all open asks first, then closes every open thread but the one being viewed", async () => {
    await click(button("Close all open"));
    expect(posts).toEqual([]);
    expect(states).toEqual({ 1: "open", 2: "open", 3: "open", 4: "closed" });
    await click(button("Close 2 open"));
    expect(states).toEqual({ 1: "open", 2: "closed", 3: "closed", 4: "closed" });
    expect(posts.sort()).toEqual(["2:closed", "3:closed"]);
  });

  it("cancelling the confirmation closes nothing", async () => {
    await click(button("Close all open"));
    await click(button("Cancel"));
    expect(posts).toEqual([]);
  });
});
