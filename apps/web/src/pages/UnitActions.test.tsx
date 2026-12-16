// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnitStory } from "../api";
import { StatusCard } from "./Unit";

const LONG_OPTION = "Land it as it is, then open a follow-up for the flaky retry logic in the scheduler tests and tell the reviewer";
const LONG_QUESTION = "The judge approved but two review threads are open on the pull request; which way should the unit lead go with them?";
const LONG_BLOCKER = "The pipeline for the merge request is still running on three stages and the required approval from the code owners is missing";

const story = {
  projectId: "p",
  unit: { seq: 4, type: "work", state: "stuck", repoId: "r", heldAt: null },
  now: { headline: "Needs you", detail: ["A short description of the unit."] },
  gates: [{ id: 9, kind: "decision", question: LONG_QUESTION, options: [LONG_OPTION, "hold"], defaultOption: null, deadline: null }],
  pr: { number: 3, url: "https://example.test/pr/3", repo: "r", forge: "gh", draft: false, blocker: LONG_BLOCKER },
  autoMerge: { since: "2026-01-01T00:00:00Z", waiting: LONG_BLOCKER },
  running: null,
  entries: [],
  notes: [],
  takesNotes: false,
} as unknown as UnitStory;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(createElement(StatusCard, { story, tone: "bell", reload: () => {} })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the unit page actions with very long action text", () => {
  it("keep every button label short", () => {
    const labels = [...host.querySelectorAll(".unit-now-actions button, .unit-now-actions a")].map((b) => b.textContent ?? "");
    expect(labels.length).toBeGreaterThanOrEqual(5);
    for (const l of labels) expect(l.length, l).toBeLessThanOrEqual(16);
    expect(labels).toContain("Cancel auto");
  });

  it("describe each action in full, as wrapping text, in the actions section", () => {
    const section = host.querySelector('[aria-label="Actions"]')!;
    const text = section.textContent ?? "";
    for (const part of [LONG_OPTION, LONG_QUESTION, LONG_BLOCKER]) expect(text).toContain(part);
    const entries = section.querySelectorAll("li");
    expect(entries.length).toBeGreaterThanOrEqual(5);
    for (const li of entries) expect(li.querySelector("button")).toBeNull();
  });

  it("gives every button one fixed size that text cannot grow", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
    document.head.append(style);
    const btn = host.querySelector(".unit-now-actions .btn")!;
    const css = getComputedStyle(btn);
    expect(css.whiteSpace).toBe("nowrap");
    expect(css.width).toBe("9rem");
    expect(css.overflow).toBe("hidden");
  });
});
