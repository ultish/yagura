// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Project } from "./Project";

const page = vi.hoisted(() => ({ data: null as unknown, reload: (() => {}) as () => void }));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  useApi: (path: string | null) => ({ data: path === "/api/projects/p" ? page.data : null, error: null, reload: page.reload }),
}));

const HELD = "2026-12-24T00:00:00Z";
const unit = (seq: number, heldAt: string | null) => ({
  id: seq,
  seq,
  type: "work",
  state: "waiting",
  repoId: "r",
  title: `Unit ${seq}`,
  attempts: [],
  maxAttempts: 2,
  request: null,
  after: [],
  heldAt,
  holdReason: null,
});
const detail = (held: Record<number, string | null>) => ({
  project: { id: "p", state: "active", goal: "g", predicate: "d", refs: [], after: [], mergePolicy: "auto", andonReason: null, environmentId: null },
  repos: [{ id: "r", defaultBranch: "main" }],
  units: Object.entries(held).map(([seq, at]) => unit(Number(seq), at)),
  deps: [],
  gates: [],
  waiting: [],
  elsewhere: [],
  threads: [],
  skills: [],
  lastLanded: null,
  lastActivityAt: HELD,
  maxInFlight: 1,
  costUsd: 0,
  budgetUsd: null,
  summary: null,
});

let root: Root;
let host: HTMLDivElement;
let answers: { path: string; reply: (ok: boolean, body?: unknown) => Promise<void> }[];
const reload = vi.fn();

const render = () => act(() => root.render(createElement(Project, { id: "p" })));
const section = (title: string) => [...host.querySelectorAll("h2")].find((h) => h.textContent === title)?.closest(".gh")?.parentElement?.textContent ?? "";
const bell = () => section("The bell · needs you");
const waiting = () => section("Waiting, in run order");
const row = (seq: number) => [...host.querySelectorAll(".item")].find((r) => r.querySelector(".seq")?.textContent === `U${seq}`)!;
const press = (seq: number, label: string) =>
  act(async () => [...row(seq).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!.click());
const ask = async (seq: number, label: string) => {
  await press(seq, label);
  await press(seq, label);
};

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
  answers = [];
  vi.stubGlobal(
    "fetch",
    (path: string) =>
      new Promise((resolve) =>
        answers.push({
          path,
          reply: (ok, body = {}) => act(async () => resolve({ ok, status: ok ? 200 : 409, statusText: "", json: async () => body })),
        }),
      ),
  );
  reload.mockClear();
  page.reload = reload;
  page.data = detail({ 1: HELD, 2: HELD, 3: null });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("resuming and pausing units on the project page", () => {
  it("moves each resumed unit at once, before the daemon has answered", async () => {
    await ask(1, "Resume");
    expect(waiting()).toContain("Unit 1");
    expect(bell()).not.toContain("Unit 1");
    expect(bell()).toContain("Unit 2");
    await ask(2, "Resume");
    expect(waiting()).toContain("Unit 2");
    expect(answers.map((a) => a.path)).toEqual(["/api/projects/p/units/1/release", "/api/projects/p/units/2/release"]);
    expect(reload).not.toHaveBeenCalled();

    await answers[0]!.reply(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keeps the unit moved when a refresh from before the resume arrives", async () => {
    await ask(1, "Resume");
    page.data = detail({ 1: HELD, 2: HELD, 3: null });
    render();
    expect(waiting()).toContain("Unit 1");
  });

  it("puts the unit back and says why when the daemon refuses", async () => {
    await ask(1, "Resume");
    await answers[0]!.reply(false, { error: "U1 is not paused" });
    expect(bell()).toContain("Unit 1");
    expect(row(1).textContent).toContain("U1 is not paused");
  });

  it("shows a pause at once, and then whatever the daemon reports", async () => {
    await ask(3, "Pause");
    expect(bell()).toContain("Unit 3");
    page.data = detail({ 1: HELD, 2: HELD, 3: HELD });
    render();
    page.data = detail({ 1: HELD, 2: HELD, 3: null });
    render();
    expect(waiting()).toContain("Unit 3");
  });
});
