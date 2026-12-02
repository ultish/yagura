// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BellItem } from "../api";
import { faviconHref } from "../lib/bellalert";

let items: BellItem[] = [];
vi.mock("../api", () => ({ useApi: () => ({ data: items, error: null, reload: () => {} }), navigate: () => {} }));
const { BellAlert } = await import("./BellAlert");

const item = (id: string): BellItem => ({ kind: "proposal", id, projectId: "p", threadId: "t", summary: "s" }) as unknown as BellItem;

// A dedicated worker runs on its own clock. The fake runs the worker's script against vitest's fake timers, while the
// page's own timers are replaced with ones that never fire: Chrome's intensive throttling of a tab hidden for more than
// five minutes wakes them once a minute, so within these few seconds they do not fire at all.
const workers = new Set<FakeWorker>();
let workerSetInterval: typeof setInterval;
let workerClearInterval: typeof clearInterval;
class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  constructor(url: string) {
    workers.add(this);
    const src = decodeURIComponent(url.slice(url.indexOf(",") + 1));
    const every = (fn: () => void, ms: number) => {
      const t = workerSetInterval(fn, ms);
      this.timers.push(t);
      return t;
    };
    new Function("postMessage", "setInterval", src)((data: unknown) => this.onmessage?.({ data }), every);
  }
  terminate() {
    for (const t of this.timers) workerClearInterval(t);
    workers.delete(this);
  }
}

let hidden = false;
let reduced = false;
let root: Root;
let link: HTMLLinkElement;

const render = (n: number) => {
  items = Array.from({ length: n }, (_, i) => item(`b${i}`));
  act(() => root.render(createElement(BellAlert)));
};
const setHidden = (h: boolean) => {
  hidden = h;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};
const lamp = () => (link.href === faviconHref(true) ? "on" : link.href === faviconHref(false) ? "off" : link.href);
const after = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  workerSetInterval = globalThis.setInterval;
  workerClearInterval = globalThis.clearInterval;
  vi.stubGlobal("setInterval", () => 0);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") && reduced, media: q }));
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  link = document.createElement("link");
  link.rel = "icon";
  document.head.append(link);
  root = createRoot(document.createElement("div"));
  hidden = false;
  reduced = false;
});

afterEach(() => {
  act(() => root.unmount());
  link.remove();
  workers.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("BellAlert favicon", () => {
  it("blinks the lamp about once a second while the tab is hidden, even when the page's own timers are throttled", () => {
    render(2);
    setHidden(true);
    const seen = [lamp()];
    for (let i = 0; i < 4; i++) {
      after(1000);
      seen.push(lamp());
    }
    expect(seen).toEqual(["on", "off", "on", "off", "on"]);
  });

  it("blinks the lamp about once a second on the visible tab too", () => {
    render(2);
    const seen = [lamp()];
    for (let i = 0; i < 4; i++) {
      after(1000);
      seen.push(lamp());
    }
    expect(seen).toEqual(["on", "off", "on", "off", "on"]);
  });

  it("keeps one blink going as the tab is hidden and shown again", () => {
    render(1);
    setHidden(true);
    setHidden(false);
    expect(workers.size).toBe(1);
    const seen = [lamp()];
    for (let i = 0; i < 2; i++) {
      after(1000);
      seen.push(lamp());
    }
    expect(seen).toEqual(["on", "off", "on"]);
  });

  it("stops the visible tab's blink with the lamp off when the bell empties", () => {
    render(1);
    after(1000);
    expect(lamp()).toBe("off");
    render(0);
    expect(lamp()).toBe("off");
    expect(workers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    after(3000);
    expect(lamp()).toBe("off");
  });

  it("blinks more slowly, every two seconds, when the system asks for reduced motion", () => {
    reduced = true;
    render(1);
    setHidden(true);
    const seen = [lamp()];
    for (let i = 0; i < 4; i++) {
      after(1000);
      seen.push(lamp());
    }
    expect(seen).toEqual(["on", "on", "off", "off", "on"]);
  });

  it("leaves no worker or timer behind when the bell empties or the component unmounts", () => {
    render(1);
    setHidden(true);
    expect(workers.size).toBe(1);
    render(0);
    expect(workers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(lamp()).toBe("off");
    render(3);
    expect(workers.size).toBe(1);
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    expect(workers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(lamp()).toBe("off");
  });
});
