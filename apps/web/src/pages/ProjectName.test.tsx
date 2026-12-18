// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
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

let name = "orders";
const posted: { url: string; body: unknown }[] = [];
const summary = () => ({
  project: {
    id: "orders",
    name,
    goal: "g",
    predicate: "p",
    state: "active",
    mergePolicy: "human",
    refs: [],
    after: [],
    environmentId: null,
    andonReason: null,
  },
  workCounts: {},
  running: 0,
  planning: false,
  maxInFlight: 2,
  openGates: 0,
  blocked: 0,
  lastLanded: null,
  summary: null,
  lastActivityAt: "2026-01-01T00:00:00Z",
  costUsd: 0,
  budgetUsd: null,
  unitWaits: [],
});
const detail = () => ({ ...summary(), repos: [], units: [], deps: [], gates: [], waiting: [], threads: [], originThreadId: null, skills: [] });
vi.stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
  if (init?.method === "POST") {
    const body = JSON.parse(init.body!) as { name: string };
    posted.push({ url, body });
    name = body.name.trim();
  }
  return { ok: true, status: 200, json: async () => (url === "/api/projects" ? [summary()] : detail()) };
});

const { Project } = await import("./Project");
const { Projects } = await import("./Projects");
const { BellRow } = await import("../ui/rows");
const { ProjectNames } = await import("../lib/project-names");

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const show = async (el: ReactElement) => {
  await act(async () => root.render(el));
  await flush();
};
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const input = () => host.querySelector<HTMLInputElement>("input[aria-label='Project name']")!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
const heading = () => host.querySelector("h1")!.textContent;

beforeEach(() => {
  name = "orders";
  posted.length = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("a project's name", () => {
  it("is renamed from the project page, which then shows the id beside it", async () => {
    await show(createElement(Project, { id: "orders" }));
    expect(heading()).toBe("orders");
    expect(host.textContent).not.toContain("@orders");
    await act(async () => button("rename").click());
    await type("Order desk");
    await act(async () => button("Save").click());
    await flush();
    expect(posted).toEqual([{ url: "/api/projects/orders/options", body: { name: "Order desk" } }]);
    expect(heading()).toBe("Order desk");
    expect(host.textContent).toContain("@orders");
  });

  it("cannot be saved blank", async () => {
    await show(createElement(Project, { id: "orders" }));
    await act(async () => button("rename").click());
    await type("   ");
    expect(button("Save").disabled).toBe(true);
  });

  it("is what the projects list links by, with the id still in the address", async () => {
    name = "Order desk";
    await show(createElement(Projects));
    const link = host.querySelector("a[href='/p/orders']")!;
    expect(link.textContent).toBe("Order desk");
  });

  it("names the project on a row that only carries its id", async () => {
    name = "Order desk";
    const item = { kind: "blocked" as const, id: "b", projectId: "orders", unit: { seq: 3, title: "t" }, reason: "r", attempts: 1, maxAttempts: 2, at: "" };
    await show(createElement(ProjectNames, null, createElement(BellRow, { item, showProject: true })));
    expect(host.querySelector("a[href='/p/orders/u/3']")!.textContent).toBe("Order desk · U3");
  });
});
