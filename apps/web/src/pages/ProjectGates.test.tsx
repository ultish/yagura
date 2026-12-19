// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Project } from "./Project";

const page = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  useApi: (path: string | null) => ({ data: path === "/api/projects/p" ? page.data : null, error: null, reload: () => {} }),
}));

const SHARED = "Split the migration into two units, land the schema change first, then backfill the old rows in a second pass";
const FIRST = `${SHARED} and keep the old column until the next release`;
const SECOND = `${SHARED} and drop the old column straight away`;

const gate = (id: number, unitId: number | null, options: string[]) => ({
  id,
  unitId,
  kind: "decision",
  state: "open",
  question: `Question ${id}?`,
  options,
  defaultOption: null,
  deadline: null,
});

let root: Root;
let host: HTMLDivElement;
let sent: { path: string; body: unknown }[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  sent = [];
  vi.stubGlobal("fetch", async (path: string, init: { body: string }) => {
    sent.push({ path, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({}) };
  });
  page.data = {
    project: { id: "p", state: "active", goal: "g", predicate: "d", refs: [], after: [], mergePolicy: "auto", andonReason: null, environmentId: null },
    repos: [{ id: "r", defaultBranch: "main" }],
    units: [{ id: 1, seq: 1, type: "work", state: "stuck", repoId: "r", title: "Unit 1", attempts: [], maxAttempts: 2, request: null }],
    deps: [],
    gates: [gate(21, null, [FIRST, SECOND]), gate(22, 1, [SECOND, FIRST, "hold"])],
    waiting: [],
    elsewhere: [],
    threads: [],
    skills: [],
    lastLanded: null,
    lastActivityAt: "2026-09-27T00:00:00Z",
    maxInFlight: 1,
    costUsd: 0,
    budgetUsd: null,
    summary: null,
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(createElement(Project, { id: "p" })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const entry = (seq: string) => [...host.querySelectorAll(".item")].find((e) => e.querySelector(".seq")!.textContent === seq)!;
const buttons = (e: Element) => [...e.querySelectorAll<HTMLButtonElement>(".actions button")];
const labels = (e: Element) => buttons(e).map((b) => b.textContent);
const answers = (e: Element) => [...e.querySelectorAll('[aria-label="Answers"] li')].map((li) => li.textContent);
const click = (e: Element, label: string) =>
  act(async () =>
    buttons(e)
      .find((b) => b.textContent === label)!
      .click(),
  );

it("shows stuck work in the project unit list", () => {
  expect(entry("U1").textContent).toContain("Unit 1");
  expect(entry("U1").textContent).toContain("Stuck; it asks you: Question 22?");
});

describe.each([
  { name: "a project-level gate", seq: "project", gateId: 21, expected: ["Answer 1", "Answer 2", "Dismiss"], full: [FIRST, SECOND] },
  { name: "a unit row's gate", seq: "U1", gateId: 22, expected: ["Answer 1", "Answer 2", "Hold", "Dismiss"], full: [SECOND, FIRST] },
])("$name with very long answers", ({ seq, gateId, expected, full }) => {
  it("has short buttons, and lists each numbered answer in full in the same entry", () => {
    expect(labels(entry(seq)).slice(0, expected.length)).toEqual(expected);
    expect(answers(entry(seq))).toEqual([`Answer 1 Answers with: ${full[0]}`, `Answer 2 Answers with: ${full[1]}`]);
    for (const b of buttons(entry(seq))) expect(b.textContent).not.toContain(SHARED);
  });

  it("puts the buttons on their own line, so the question keeps the width", () => {
    expect(entry(seq).classList.contains("stacked")).toBe(true);
  });

  it("sends the whole answer the clicked button stands for", async () => {
    await click(entry(seq), "Answer 2");
    expect(sent).toEqual([{ path: `/api/gates/${gateId}/answer`, body: { answer: full[1] } }]);
  });
});

describe("a gate with only standard answers", () => {
  beforeEach(() => {
    page.data = { ...(page.data as object), gates: [gate(23, null, ["accept", "hold"])] };
    act(() => root.render(createElement(Project, { id: "p" })));
  });

  it("names them on the buttons and adds no list", () => {
    expect(labels(entry("project"))).toEqual(["Accept", "Hold", "Dismiss"]);
    expect(answers(entry("project"))).toEqual([]);
    expect(entry("project").classList.contains("stacked")).toBe(false);
  });
});
