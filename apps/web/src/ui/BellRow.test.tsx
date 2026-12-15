// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BellItem } from "../api";

const calls: { path: string; body: unknown }[] = [];
vi.mock("../api", () => ({
  api: async (path: string, init?: { body?: unknown }) => void calls.push({ path, body: init?.body }),
  useNow: () => Date.now(),
  navigate: () => {},
}));
vi.mock("./Link", () => ({ Link: (p: { children?: unknown }) => createElement("a", null, p.children as never) }));
const { BellRow } = await import("./rows");

const gate = (over: Partial<Extract<BellItem, { kind: "gate" }>["gate"]>): BellItem => ({
  kind: "gate",
  id: "gate:7",
  projectId: "p",
  unit: null,
  request: null,
  at: "2026-01-01T00:00:00Z",
  gate: { id: 7, kind: "planner", question: "Postgres or SQLite?", options: [], defaultOption: null, deadline: null, ...over },
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
const labels = () => [...host.querySelectorAll("button")].map((b) => b.textContent);

describe("a gate in the bell", () => {
  it("shows Dismiss on a gate with no options, and clicking it dismisses that gate", async () => {
    act(() => root.render(createElement(BellRow, { item: gate({}), showProject: true })));
    expect(labels()).toEqual(["Dismiss"]);
    await act(async () => void host.querySelector("button")!.click());
    expect(calls).toEqual([{ path: "/api/gates/7/dismiss", body: {} }]);
  });

  it("keeps the option buttons and adds Dismiss after them", () => {
    act(() => root.render(createElement(BellRow, { item: gate({ kind: "land", options: ["land", "hold"], defaultOption: "hold" }), showProject: true })));
    expect(labels()).toEqual(["Merge", "Hold", "Dismiss"]);
  });
});
