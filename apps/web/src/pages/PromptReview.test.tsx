// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PromptReviews } from "./PromptReview";
import { Prompts } from "./Prompts";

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
      { path: "/api/prompt-suggestions/9/accept", method: "POST", body: { before: "Judge everything.\n" } },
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
    expect(sent).toEqual([{ path: "/api/prompt-suggestions/9/accept", method: "POST", body: { text: "My wording.", before: "Judge everything.\n" } }]);
  });

  const lines = () => [...host.querySelectorAll("[data-suggestion] [data-diff] > div")].map((d) => d.textContent);
  const type = async (area: HTMLTextAreaElement, text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("shows the diff against guidance the developer saves on the same page", async () => {
    let guidance = "Judge everything.\n";
    vi.stubGlobal("fetch", async (path: string, init?: { method?: string; body?: string }) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      if (path === "/api/prompts" && init?.method === "PUT") guidance = `${JSON.parse(init.body!).text}\n`;
      if (path.startsWith("/api/projects/p/prompt-reviews"))
        return json([review({ suggestions: [{ ...suggestion, before: guidance, stale: guidance !== suggestion.before }] })]);
      if (path.startsWith("/api/prompts?"))
        return json({
          projectId: "p",
          allNotes: null,
          roles: [
            {
              role: "judge",
              default: "Judge everything.\n",
              global: null,
              project: guidance,
              source: "project",
              sha: guidance,
              notes: null,
              lastAttemptId: null,
              followUps: [],
            },
          ],
        });
      return json({ guidance: [], notes: [] });
    });
    await act(async () => root.render(createElement(Prompts, { projectId: "p" })));
    await settle();
    expect(lines()).toEqual(["- Judge everything.", "+ Judge only acceptance."]);
    await type(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Judge guidance"]')!, "My own guidance.");
    await click("Save for this project");
    await settle();
    expect(lines()).toEqual(["- My own guidance.", "+ Judge only acceptance."]);
    expect(host.textContent).toContain("The guidance changed since this was suggested");
    expect(button("Accept").disabled).toBe(true);
  });

  it("keeps open suggestions actionable on project Prompts and remembers resolved suggestions for each review", async () => {
    const accepted = { ...suggestion, id: 10, state: "accepted", why: "Accepted the clearer guidance" };
    const rejected = { ...suggestion, id: 11, state: "rejected", why: "Rejected a redundant note" };
    let current = review({ suggestions: [accepted, suggestion, rejected] });
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
    vi.stubGlobal("fetch", async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/prompts?project=p")
        return Response.json({
          allNotes: null,
          roles: [{ role: "judge", default: suggestion.before, source: "default", project: null, global: null, sha: "default", notes: null, followUps: [] }],
        });
      if (path === "/api/projects/p/prompt-reviews") return Response.json([current]);
      if (init?.method === "POST") sent.push({ path, method: init.method, body: JSON.parse(init.body!) });
      return Response.json({ guidance: [], notes: [] });
    });
    const showPage = async () => {
      await act(async () => root.render(createElement(Prompts, { projectId: "p" })));
      await settle();
    };
    const remount = async () => {
      act(() => root.unmount());
      root = createRoot(host);
      await showPage();
    };
    const visibleText = () => {
      const panel = host.querySelector('[aria-label="Prompt review"]')!.cloneNode(true) as HTMLElement;
      panel.querySelectorAll("[hidden]").forEach((el) => el.remove());
      return panel.textContent;
    };
    await showPage();
    expect(button("Resolved (2)")?.getAttribute("aria-expanded")).toBe("false");
    expect(visibleText()).toContain(suggestion.why);
    expect(visibleText()).toContain("One judge problem.");
    expect(visibleText()).toContain("no test command");
    expect(visibleText()).not.toContain(accepted.why);
    expect(visibleText()).not.toContain(rejected.why);
    await click("Accept");
    expect(sent).toEqual([{ path: "/api/prompt-suggestions/9/accept", method: "POST", body: { before: suggestion.before } }]);
    await click("Resolved (2)");
    expect(visibleText()).toContain(accepted.why);
    expect(visibleText()).toContain(rejected.why);
    await remount();
    expect(button("Resolved (2)")?.getAttribute("aria-expanded")).toBe("true");
    expect(visibleText()).toContain(accepted.why);
    expect(visibleText()).toContain(rejected.why);

    current = { ...current, id: 2 };
    await remount();
    expect(button("Resolved (2)")?.getAttribute("aria-expanded")).toBe("false");
    current = review({ suggestions: [suggestion] });
    await remount();
    expect(visibleText()).not.toContain("Resolved (");
    expect(button("Reject").disabled).toBe(false);
  });

  it("shows what is there now after a decision is refused", async () => {
    await show();
    vi.stubGlobal("fetch", async (_path: string, init?: { method?: string }) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (init?.method !== "GET") return json({ error: "the judge guidance changed" }, 409);
      return json([review({ suggestions: [{ ...suggestion, before: "Edited elsewhere.\n", stale: true }] })]);
    });
    await click("Accept");
    expect(host.textContent).toContain("the judge guidance changed");
    expect(lines()).toEqual(["- Edited elsewhere.", "+ Judge only acceptance."]);
    expect(changed).toBe(1);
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
