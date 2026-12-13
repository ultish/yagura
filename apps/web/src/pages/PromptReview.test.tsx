// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PromptReviews } from "./PromptReview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const suggestion = {
  id: 9,
  role: "judge",
  kind: "guidance",
  cause: "judge",
  text: "Judge only acceptance.",
  why: "the judge asked for things nobody wanted",
  units: [2, 5],
  state: "open",
  before: "Judge everything.\n",
  after: "Judge only acceptance.\n",
  replacesDefault: true,
  stale: false,
};
const review = (over: object = {}) => ({
  id: 1,
  projectId: "p",
  state: "done",
  units: [2, 5],
  summary: "One judge problem.",
  error: null,
  findings: [{ cause: "environment", units: [5], text: "no test command" }],
  suggestions: [suggestion],
  startedAt: "2026-01-01T00:00:00Z",
  endedAt: "2026-01-01T00:01:00Z",
  ...over,
});

let host: HTMLDivElement;
let root: Root;
let served: object[];
let sent: { path: string; method: string; body: unknown }[];
let changed: number;

beforeEach(() => {
  served = [review()];
  sent = [];
  changed = 0;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== "GET") sent.push({ path, method: init!.method!, body: init!.body ? JSON.parse(init!.body) : undefined });
    return new Response(JSON.stringify(init?.method === "GET" ? served : {}), { headers: { "content-type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const show = async () => {
  await act(async () => root.render(createElement(PromptReviews, { projectId: "p", onChange: () => changed++ })));
  await settle();
};
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
const click = async (name: string) => {
  await act(async () => button(name).click());
  await settle();
};

describe("a project's prompt review", () => {
  it("shows each suggestion's role, diff, reason and units, warns about a replacement, and reports other causes", async () => {
    await show();
    const text = host.textContent!;
    expect(text).toContain("Judge");
    expect(text).toContain("the judge asked for things nobody wanted");
    expect(text).toContain("future default updates will no longer reach this project");
    expect(text).toContain("Environment, not a prompt problem");
    expect(text).toContain("no test command");
    expect([...host.querySelectorAll("[data-diff] > div")].map((d) => d.textContent)).toEqual(["- Judge everything.", "+ Judge only acceptance."]);
    expect([...host.querySelectorAll("[data-suggestion] a")].map((a) => a.getAttribute("href"))).toEqual(["/p/p/u/2", "/p/p/u/5"]);
    expect(sent).toEqual([]);
  });

  it("accepts and rejects", async () => {
    await show();
    await click("Accept");
    await click("Reject");
    expect(sent).toEqual([
      { path: "/api/prompt-suggestions/9/accept", method: "POST", body: {} },
      { path: "/api/prompt-suggestions/9/reject", method: "POST", body: {} },
    ]);
    expect(changed).toBe(2);
  });

  it("accepts the developer's edit", async () => {
    await show();
    await click("Edit");
    const area = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "My wording.");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...host.querySelectorAll("[data-diff] > div")].map((d) => d.textContent)).toEqual(["- Judge everything.", "+ My wording."]);
    await click("Accept edited");
    expect(sent).toEqual([{ path: "/api/prompt-suggestions/9/accept", method: "POST", body: { text: "My wording." } }]);
  });

  it("starts a review, and shows one under way", async () => {
    served = [];
    await show();
    await click("Review prompts");
    expect(sent).toEqual([{ path: "/api/projects/p/prompt-reviews", method: "POST", body: {} }]);
    served = [review({ state: "running", summary: null, suggestions: [], findings: [] })];
    await click("Review prompts");
    expect(host.textContent).toContain("Reading 2 units");
    expect(button("Review prompts").disabled).toBe(true);
  });

  it("says why when it suggests nothing", async () => {
    served = [review({ suggestions: [], summary: "Every rejection was a correct catch." })];
    await show();
    expect(host.textContent).toContain("No suggestions");
    expect(host.textContent).toContain("Every rejection was a correct catch.");
  });
});
