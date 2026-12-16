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

const show = (s: UnitStory) => act(() => root.render(createElement(StatusCard, { story: s, tone: "bell", reload: () => {} })));
const withGates = (gates: unknown[]) => ({ ...story, gates }) as unknown as UnitStory;
const gate = (id: number, options: string[]) => ({ id, kind: "decision", question: `Question ${id}?`, options, defaultOption: null, deadline: null });
const buttons = () => [...host.querySelectorAll(".unit-now-actions button, .unit-now-actions a")].map((b) => b.textContent ?? "");
const entries = () => [...host.querySelectorAll('[aria-label="Actions"] li')].map((li) => li.textContent ?? "");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  show(story);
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

  it("lists a Read button once, only when a gate with options shows it", () => {
    show(withGates([gate(1, ["land", "hold"]), gate(2, ["accept", "hold"])]));
    expect(buttons().filter((l) => l === "Read PR")).toHaveLength(1);
    expect(entries().filter((e) => e.startsWith("Read PR"))).toHaveLength(1);

    show(withGates([gate(3, [])]));
    expect(buttons()).not.toContain("Read PR");
    expect(entries().some((e) => e.startsWith("Read PR"))).toBe(false);
    expect(entries().some((e) => e.startsWith("Send"))).toBe(true);
  });

  it("tells two long options with a common prefix apart, by label and by entry", () => {
    const a = `${LONG_OPTION} and merge it`;
    const b = `${LONG_OPTION} and hold it`;
    show(withGates([gate(5, [a, b])]));
    const labels = buttons().filter((l) => l.startsWith("Answer"));
    expect(labels).toEqual(["Answer 1", "Answer 2"]);
    const list = entries();
    expect(list.find((e) => e.startsWith("Answer 1"))).toContain(a);
    expect(list.find((e) => e.startsWith("Answer 2"))).toContain(b);
  });

  describe("with two open gates that offer the same options", () => {
    const landGates = () => withGates([gate(11, ["land", "hold"]), gate(12, ["land", "hold"])]);
    const click = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".unit-now-actions button")].find((b) => b.textContent === label)!.click();
    const posts = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })),
      );
    });

    it("show the same buttons as one such gate: Merge, Dismiss and Read PR once each", () => {
      show(withGates([gate(11, ["land", "hold"])]));
      const one = buttons();
      show(landGates());
      expect(buttons()).toEqual(one);
      for (const label of ["Merge", "Dismiss", "Read PR"])
        expect(
          buttons().filter((x) => x === label),
          label,
        ).toHaveLength(1);
      expect(entries().filter((e) => e.startsWith("Merge"))).toHaveLength(1);
    });

    it("answer every gate in the group with one click", async () => {
      show(landGates());
      await act(async () => click("Merge"));
      expect(posts().sort()).toEqual(["/api/gates/11/answer", "/api/gates/12/answer"]);
    });

    it("dismiss every gate in the group with one click", async () => {
      show(landGates());
      await act(async () => click("Dismiss"));
      expect(posts().sort()).toEqual(["/api/gates/11/dismiss", "/api/gates/12/dismiss"]);
    });

    it("still show each gate's own buttons when the options differ", () => {
      show(withGates([gate(11, ["land", "hold"]), gate(12, ["accept", "hold"])]));
      const l = buttons();
      expect(l.filter((x) => x === "Merge")).toHaveLength(1);
      expect(l.filter((x) => x === "Accept")).toHaveLength(1);
      expect(l.filter((x) => x === "Dismiss")).toHaveLength(2);
    });
  });
});
