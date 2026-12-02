// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savedOrder } from "../lib/sort";
import { buildTimeline } from "../lib/timeline";
import type { LogLine } from "../api";
import { OrderToggle, useTimeOrder } from "../ui/OrderToggle";
import { StepLog } from "./Agent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const said = (line: number, text: string, at: number | null = 1_000 + line): LogLine => ({
  line,
  at,
  raw: "",
  events: [{ kind: "text", text, parentId: null } as unknown as LogLine["events"][number]],
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const words = ["first", "second", "third", "fourth", "steer box"];
const shown = () => {
  const text = host.querySelector("section")?.textContent ?? "";
  return words.filter((w) => text.includes(w)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
};

function Page({ lines, steer }: { lines: LogLine[]; steer: boolean }) {
  const [order, flip] = useTimeOrder();
  const steps = buildTimeline(lines).steps;
  return createElement(
    "div",
    null,
    createElement(OrderToggle, { order, onFlip: flip }),
    createElement(
      "section",
      null,
      createElement(StepLog, { steps, start: 1_000, live: true, order, tail: steer ? createElement("div", { "data-steer": "" }, "steer box") : null }),
    ),
  );
}

const toggle = () => host.querySelector("button.hub-sort") as HTMLButtonElement;

describe("a session log's time order", () => {
  const lines = [said(1, "first"), said(2, "second", null), said(3, "third")];

  it("shows oldest first by default, with the steer box after the newest step", () => {
    act(() => root.render(createElement(Page, { lines, steer: true })));
    expect(toggle().textContent).toBe("Oldest first ↑");
    expect(toggle().title).toBe("Showing the oldest first; click for the newest first");
    expect(shown()).toEqual(["first", "second", "third", "steer box"]);
  });

  it("flips to newest first, saves the choice, and puts the steer box above the newest step", () => {
    act(() => root.render(createElement(Page, { lines, steer: true })));
    act(() => toggle().click());
    expect(toggle().textContent).toBe("Newest first ↓");
    expect(toggle().title).toBe("Showing the newest first; click for the oldest first");
    expect(savedOrder()).toBe("newest");
    expect(shown()).toEqual(["steer box", "third", "second", "first"]);
  });

  it("reads the saved choice, and a newly streamed step lands next to the newest end", () => {
    localStorage.setItem("yagura.unit.order", "newest");
    act(() => root.render(createElement(Page, { lines, steer: false })));
    expect(toggle().textContent).toBe("Newest first ↓");
    act(() => root.render(createElement(Page, { lines: [...lines, said(4, "fourth")], steer: false })));
    expect(shown()).toEqual(["fourth", "third", "second", "first"]);
    act(() => toggle().click());
    expect(shown()).toEqual(["first", "second", "third", "fourth"]);
    expect(savedOrder()).toBe("oldest");
  });
});
