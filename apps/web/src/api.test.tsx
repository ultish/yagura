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
const stored = new Map([["yagura.tour", "1"]]);
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) });

class FakeStream {
  static last: FakeStream;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (() => void)[]>();
  constructor() {
    FakeStream.last = this;
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  emit(name: string) {
    if (name === "error") this.onerror?.();
    this.listeners.get(name)?.forEach((l) => l());
  }
  close() {}
}
vi.stubGlobal("EventSource", FakeStream);
window.scrollTo = () => {};

type Reply = "ok" | "refused" | "cut" | { status: number; body?: string };
let reply: (path: string) => Reply;
let bodies: Record<string, unknown>;
let calls: { method: string; path: string }[];

vi.stubGlobal("fetch", async (path: string, init?: { method?: string }) => {
  calls.push({ method: init?.method ?? "GET", path });
  const r = reply(path);
  if (r === "refused") throw new TypeError("Failed to fetch");
  const status = typeof r === "object" ? r.status : 200;
  const text = r === "ok" ? JSON.stringify(path in bodies ? bodies[path] : []) : r === "cut" ? '[{"project":' : (r.body ?? "");
  return new Response(text, { status });
});

const { App } = await import("./App");
const { api, navigate, useApi, useNeedsToken } = await import("./api");

const project = (name: string) => ({
  project: { id: name, name, goal: "Stand", state: "active", mergePolicy: "ask", after: [], andonReason: null },
  workCounts: {},
  running: 0,
  planning: false,
  maxInFlight: 1,
  openGates: 0,
  blocked: 0,
  lastLanded: null,
  summary: null,
  lastActivityAt: "2026-12-30T00:00:00Z",
  costUsd: 0,
  budgetUsd: null,
  unitWaits: [],
});

let host: HTMLElement;
let root: Root;
const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const count = (path: string) => calls.filter((c) => c.path === path).length;

let seen: { data: unknown; error: string | null; offline: boolean; reload: () => void };
function Probe({ path }: { path: string }) {
  seen = useApi<unknown>(path);
  return null;
}
const probe = async (path: string) => {
  await act(async () => root.render(createElement(Probe, { path })));
  await pass();
};
const reload = async () => {
  await act(async () => seen.reload());
  await pass();
};
const view = () => ({ data: seen.data, error: seen.error, offline: seen.offline });

beforeEach(() => {
  vi.useFakeTimers();
  reply = () => "ok";
  bodies = { "/api/a": { v: "a1" }, "/api/b": { v: "b1" } };
  calls = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("useApi over a lost connection", () => {
  for (const lost of ["refused", "cut"] as const) {
    it(`keeps the data when a refresh is ${lost}, and reads again every 3 seconds until it succeeds`, async () => {
      await probe("/api/a");
      reply = () => lost;
      await reload();
      expect(view()).toEqual({ data: { v: "a1" }, error: null, offline: true });
      await pass(2999);
      expect(count("/api/a")).toBe(2);
      await pass(1);
      expect(count("/api/a")).toBe(3);
      reply = () => "ok";
      bodies["/api/a"] = { v: "a2" };
      await pass(3000);
      expect(view()).toEqual({ data: { v: "a2" }, error: null, offline: false });
      await pass(10_000);
      expect(count("/api/a")).toBe(4);
    });

    it(`shows an error when the first load is ${lost}, then loads by itself`, async () => {
      reply = () => lost;
      await probe("/api/a");
      expect(seen.data).toBeNull();
      expect(seen.error).toEqual(expect.any(String));
      expect(seen.offline).toBe(true);
      reply = () => "ok";
      await pass(3000);
      expect(view()).toEqual({ data: { v: "a1" }, error: null, offline: false });
    });
  }

  for (const status of [404, 500]) {
    it(`shows the daemon's ${status} message and does not retry`, async () => {
      await probe("/api/a");
      reply = () => ({ status, body: '{"error":"project not found"}' });
      await reload();
      expect(view()).toEqual({ data: { v: "a1" }, error: "project not found", offline: false });
      await pass(10_000);
      expect(count("/api/a")).toBe(2);
    });
  }

  it("never shows one path's data for another, and stops retrying the old path", async () => {
    await probe("/api/a");
    reply = () => "refused";
    await reload();
    await probe("/api/b");
    expect(seen.data).toBeNull();
    const before = count("/api/a");
    await pass(9000);
    expect(count("/api/a")).toBe(before);
    expect(count("/api/b")).toBe(4);
  });

  it("stops retrying once unmounted", async () => {
    reply = () => "refused";
    await probe("/api/a");
    await act(async () => root.render(null));
    await pass(10_000);
    expect(count("/api/a")).toBe(1);
  });

  for (const lost of ["refused", "cut"] as const) {
    it(`does not send an action again when it is ${lost}`, async () => {
      reply = () => lost;
      await expect(api("/api/threads", { body: { message: "hi" } })).rejects.toThrow();
      await pass(10_000);
      expect(calls).toEqual([{ method: "POST", path: "/api/threads" }]);
    });
  }
});

describe("the dashboard over a lost connection", () => {
  const open = async () => {
    bodies = { "/api/projects": [project("alpha")], "/api/health": { ok: true, home: "/h" }, "/api/cost": null, "/api/bell": [] };
    history.replaceState(null, "", "/projects");
    await act(async () => root.render(createElement(App)));
    await pass();
  };
  const changed = async () => {
    await act(async () => FakeStream.last.emit("yagura"));
    await pass(250);
  };
  const header = () => host.querySelector(".hdr-host")?.textContent;
  const names = () => [...host.querySelectorAll(".tbl-name a")].map((a) => a.textContent);

  for (const lost of ["refused", "cut"] as const) {
    it(`keeps the page up when a refresh is ${lost}, says so in the header, and recovers`, async () => {
      await open();
      expect(names()).toEqual(["alpha"]);
      reply = () => lost;
      await changed();
      expect(names()).toEqual(["alpha"]);
      expect(header()).toBe("daemon unreachable");
      expect(host.textContent).not.toContain("Failed to fetch");
      reply = () => "ok";
      bodies["/api/projects"] = [project("beta")];
      await pass(3000);
      expect(names()).toEqual(["beta"]);
      expect(header()).toBe(location.host);
    });
  }

  it("reads again when the live stream reconnects after a drop", async () => {
    await open();
    await act(async () => FakeStream.last.emit("error"));
    await pass(250);
    bodies["/api/projects"] = [project("beta")];
    await pass(10_000);
    expect(names()).toEqual(["alpha"]);
    await act(async () => FakeStream.last.emit("open"));
    await pass(250);
    expect(names()).toEqual(["beta"]);
  });

  it("says unreachable when a polled read fails while the stream is down and no event arrives", async () => {
    await open();
    reply = (path) => (path === "/api/cost" ? "refused" : "ok");
    await act(async () => FakeStream.last.emit("error"));
    await pass(250);
    await pass(30_000);
    expect(names()).toEqual(["alpha"]);
    expect(header()).toBe("daemon unreachable");
    reply = () => "ok";
    await pass(3000);
    expect(header()).toBe(location.host);
  });

  it("says unreachable when a polled read alone fails", async () => {
    await open();
    reply = (path) => (path === "/api/cost" ? "cut" : "ok");
    await pass(30_000);
    expect(header()).toBe("daemon unreachable");
    reply = () => "ok";
    await pass(3000);
    expect(header()).toBe(location.host);
  });

  it("finds out from the dropped stream alone that the daemon is gone", async () => {
    await open();
    reply = () => "refused";
    await act(async () => FakeStream.last.emit("error"));
    await pass(250);
    expect(names()).toEqual(["alpha"]);
    expect(header()).toBe("daemon unreachable");
  });

  it("forgets a failing read once its page is left", async () => {
    await open();
    reply = (path) => (path === "/api/inbox" ? "refused" : "ok");
    await act(async () => navigate("/gates"));
    await pass();
    expect(header()).toBe("daemon unreachable");
    await act(async () => navigate("/projects"));
    await pass();
    expect(header()).toBe(location.host);
  });
});

// Last: a 401 locks the module for good, as it does the page until reload.
describe("a refused token", () => {
  it("asks for the token on a 401 whose body cannot be read", async () => {
    let needs = false;
    function Lock() {
      needs = useNeedsToken();
      return null;
    }
    await act(async () => root.render(createElement(Lock)));
    reply = () => ({ status: 401, body: "{" });
    await act(async () => void (await api("/api/a").catch(() => {})));
    expect(needs).toBe(true);
  });
});
