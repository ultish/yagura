// @vitest-environment jsdom
import { act, createElement } from "react";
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

const { Talk } = await import("./Talk");

let running = true;
vi.stubGlobal("fetch", async (path: string, init: { method: string }) => {
  let json: unknown = path.endsWith("/live-calls") ? { calls: [], running: true } : [];
  if (path === "/api/watchman-turns/4/withdraw" && init.method === "POST") {
    running = false;
    json = { texts: ["first half\nsecond half", "and this"] };
  } else if (path === "/api/threads/5")
    json = {
      thread: { id: 5, title: "Talk 5", state: "open", autonomy: "propose", projects: [] },
      busy: running,
      turnId: running ? 4 : null,
      projects: [],
      messages: [],
      decisions: [],
      questions: [],
      proposals: [],
      session: null,
      sessionStarts: [],
      queued: [],
    };
  return { ok: true, status: 200, json: async () => json };
});

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const stop = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Stop and edit");

beforeEach(() => {
  running = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the talk page", () => {
  it("offers Stop and edit while a reply runs and fills the composer with every withdrawn message in order", async () => {
    await act(async () => root.render(createElement(Talk, { threadId: 5 })));
    await flush();
    await act(async () => stop()!.click());
    await flush();
    expect(host.querySelector("textarea")!.value).toBe("first half\nsecond half\n\nand this");
  });
});
