// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTimeline } from "../lib/timeline";
import type { LogLine } from "../api";
import { SteerBox, StepLog } from "./Agent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let sent: unknown[] = [];
let steers: object[] = [];

beforeEach(() => {
  sent = [];
  steers = [];
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", async (path: string, init: { method: string; body?: string }) => {
    if (init.method !== "GET") sent.push({ path, body: JSON.parse(init.body!) });
    return new Response(JSON.stringify(init.method === "GET" ? steers : {}), { headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const mount = async () => act(async () => root.render(createElement(SteerBox, { attemptId: 7 })));
const field = () => host.querySelector("textarea")!;
const button = () => host.querySelector("button")!;
const type = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = async (shiftKey = false) => {
  const e = new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true });
  await act(async () => void field().dispatchEvent(e));
  return e;
};
const posted = (message: string) => ({ path: "/api/attempts/7/steer", body: { message } });

describe("the box that tells a running agent something", () => {
  it("leaves Shift+Enter to the field, and sends the whole message on Enter, then empties", async () => {
    await mount();
    type("stop that\nuse the other file");
    expect((await enter(true)).defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
    expect((await enter()).defaultPrevented).toBe(true);
    expect(sent).toEqual([posted("stop that\nuse the other file")]);
    expect(field().value).toBe("");
  });

  it("sends the line breaks with the Send button", async () => {
    await mount();
    type("one\n\n  two");
    await act(async () => button().click());
    expect(sent).toEqual([posted("one\n\n  two")]);
  });

  it("does not send an empty or whitespace-only message", async () => {
    await mount();
    for (const value of ["", "  \n\n  "]) {
      type(value);
      expect(button().disabled).toBe(true);
      await enter();
      await act(async () => button().click());
    }
    expect(sent).toEqual([]);
  });

  it("offers no @ mention suggestions", async () => {
    await mount();
    type("@sh");
    await act(async () => new Promise((r) => setTimeout(r, 200)));
    expect(host.querySelector('[role="listbox"], [role="combobox"]')).toBeNull();
  });

  it("shows a message not yet read with its line breaks", async () => {
    steers = [{ id: 1, state: "sent", reason: null, body: "first line\nsecond line" }];
    await mount();
    expect(host.querySelector(".steer-pending")!.textContent).toContain("first line\nsecond line");
  });
});

describe("what you told the agent, in its log", () => {
  it("keeps single line breaks and indentation", () => {
    const line = { line: 1, at: 1, raw: "", events: [{ kind: "user_text", text: "first line\nsecond line\n    indented\n- item\n  more of it" }] };
    const steps = buildTimeline([line as unknown as LogLine]).steps;
    act(() => root.render(createElement(StepLog, { steps, start: 0, live: true, order: "oldest" })));
    expect(host.querySelector(".steer-said p")!.textContent).toBe("first line\nsecond line\n    indented");
    expect(host.querySelector(".steer-said li")!.textContent).toBe("item\nmore of it");
  });
});
