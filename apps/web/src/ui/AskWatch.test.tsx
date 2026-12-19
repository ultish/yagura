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
HTMLDialogElement.prototype.show = HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
  this.open = false;
};

const { AskWatch } = await import("./AskWatch");
const { Project } = await import("../pages/Project");
const { parseMentions } = await import("@yagura/core/domain");

interface Msg {
  id: number;
  threadId: number;
  role: string;
  body: string;
}
let messages: Msg[] = [];
let proposals: object[] = [];
let queued: number[] = [];
let turnId: number | null = null;
let finished = false;
let posts: { path: string; method: string; body: unknown }[] = [];
let projectOrigin: number | null = null;

const view = (id: number) => ({
  thread: { id, title: `Talk ${id}`, state: "open", autonomy: "propose" },
  busy: turnId !== null || queued.length > 0,
  turnId,
  projects: [],
  messages: messages.filter((m) => m.threadId === id).map((m) => ({ ...m, createdAt: "2026-01-01T00:00:00Z", turnLog: null })),
  decisions: [],
  questions: [],
  proposals: proposals.filter((p) => (p as { threadId: number }).threadId === id),
  session: null,
  sessionStarts: [],
  queued,
});

const shop = () => ({
  project: { id: "shop", state: "active", goal: "sell things", predicate: "sold", refs: [], after: [], mergePolicy: "human", environmentId: null },
  repos: [],
  units: [],
  deps: [],
  gates: [],
  waiting: [],
  threads: [1, 2],
  originThreadId: projectOrigin,
  skills: [],
  maxInFlight: 1,
  costUsd: 0,
  budgetUsd: null,
});

const say = (threadId: number, role: string, body: string) => messages.push({ id: messages.length + 1, threadId, role, body });

URL.createObjectURL = (f: Blob) => `blob:${(f as File).name}`;
URL.revokeObjectURL = () => {};

vi.stubGlobal("fetch", async (path: string, init: { method: string; body?: string }) => {
  const body = init.body ? JSON.parse(init.body) : undefined;
  if (init.method !== "GET") posts.push({ path, method: init.method, body });
  let json: unknown = {};
  let m: RegExpExecArray | null;
  if ((m = /^\/api\/mentions\/([^/]+)\/messages$/.exec(path))) {
    const token = decodeURIComponent(m[1]!);
    json = messages
      .filter((x) => parseMentions(x.body).some((t) => t === token || (!token.includes("/") && t.startsWith(`${token}/`))))
      .reverse()
      .map((x) => ({ threadId: x.threadId, messageId: x.id }));
  } else if (path === "/api/threads" && init.method === "POST") {
    say(9, "human", body.message);
    say(9, "watchman", "Looking at it now.");
    json = view(9);
  } else if (path === "/api/threads") {
    json = shop().threads.map((id) => view(id).thread);
  } else if ((m = /^\/api\/threads\/(\d+)\/messages$/.exec(path))) {
    say(Number(m[1]), "human", body.message);
    say(Number(m[1]), "watchman", "Noted.");
    json = view(Number(m[1]));
  } else if ((m = /^\/api\/watchman-turns\/(\d+)\/withdraw$/.exec(path))) {
    if (finished) return { ok: false, status: 409, json: async () => ({ error: "too late: that reply had already finished" }) };
    const taken = messages.filter((x) => x.role === "human" && !queued.includes(x.id));
    messages = messages.filter((x) => !taken.includes(x));
    turnId = null;
    json = { texts: taken.map((x) => x.body) };
  } else if ((m = /^\/api\/threads\/(\d+)\/messages\/(\d+)$/.exec(path))) {
    messages = messages.filter((x) => x.id !== Number(m![2]));
  } else if ((m = /^\/api\/threads\/(\d+)$/.exec(path))) json = view(Number(m[1]));
  else if (path === "/api/projects") json = [];
  else if (path === "/api/projects/shop") json = shop();
  else if (path.endsWith("/live-calls")) json = { calls: [], running: true };
  return { ok: true, status: 200, json: async () => json };
});

let host: HTMLElement;
let root: Root;

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const panel = () => host.querySelector<HTMLDialogElement>("dialog.ask-panel");
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name)!;
const click = async (name: string) => {
  await act(async () => button(name).click());
  await flush();
};
const composer = () => host.querySelector("textarea")!;
const type = async (text: string) => {
  const el = composer();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const send = async (text: string) => {
  const el = composer();
  await type(text);
  await act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await flush();
};
const pngFile = (name = "shot.png", type = "image/png", bytes = [0x89, 0x50, 0x4e, 0x47]) => new File([new Uint8Array(bytes)], name, { type });
const paste = async (...files: File[]) => {
  const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { files, items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })), getData: () => "" },
  });
  await act(async () => void composer().dispatchEvent(event));
  await flush();
  return event;
};
const previews = () => [...host.querySelectorAll<HTMLImageElement>(".pasted-images img")].map((i) => i.getAttribute("src"));
const talkLink = () => [...host.querySelectorAll("a")].find((a) => a.textContent?.startsWith("Open on Talk"))!.getAttribute("href");

const mount = async (origin: number | null) => {
  await act(async () => root.render(createElement(AskWatch, { projectId: "shop", seq: 3, originThreadId: origin })));
  await flush();
};

beforeEach(() => {
  history.pushState(null, "", "/p/shop/u/3");
  messages = [];
  proposals = [];
  queued = [];
  turnId = null;
  finished = false;
  posts = [];
  projectOrigin = null;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("pasting an image into the watch input", () => {
  it("shows a thumbnail with a remove button, and sends the image with the message", async () => {
    await mount(null);
    await click("Ask the watch");
    const event = await paste(pngFile());
    expect(event.defaultPrevented).toBe(true);
    expect(previews()).toEqual(["blob:shot.png"]);
    await send("what is this?");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ message: "what is this?", images: [{ type: "image/png", data: btoa("\x89PNG") }] });
    expect(previews()).toEqual([]);
  });

  it("drops a removed image from the preview and from what is sent", async () => {
    await mount(null);
    await click("Ask the watch");
    await paste(pngFile("a.png"), pngFile("b.png"));
    expect(previews()).toEqual(["blob:a.png", "blob:b.png"]);
    await act(async () => host.querySelectorAll<HTMLButtonElement>(".pasted-images button")[0]!.click());
    expect(previews()).toEqual(["blob:b.png"]);
    await send("one only");
    expect((posts[0]!.body as { images: unknown[] }).images).toEqual([{ type: "image/png", data: btoa("\x89PNG") }]);
  });

  it("sends an image alone, and sends no images field when nothing was pasted", async () => {
    await mount(null);
    await click("Ask the watch");
    await send("plain words");
    expect(posts[0]!.body).toEqual({ message: "plain words" });
    await paste(pngFile());
    await type("");
    await act(async () => button("Send").click());
    await flush();
    expect(posts[1]!.body).toEqual({ message: "", images: [{ type: "image/png", data: btoa("\x89PNG") }] });
  });

  it("refuses a file that is not an accepted image, says why, and leaves the paste alone", async () => {
    await mount(null);
    await click("Ask the watch");
    const event = await paste(pngFile("x.svg", "image/svg+xml"));
    expect(previews()).toEqual([]);
    expect(event.defaultPrevented).toBe(true);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("png, jpeg, gif and webp");
  });

  it("lets a text paste through untouched", async () => {
    await mount(null);
    await click("Ask the watch");
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [], items: [], getData: () => "hello" } });
    await act(async () => void composer().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(previews()).toEqual([]);
  });
});

describe("Ask the watch on a unit page", () => {
  it("opens the latest conversation that mentions the unit, ahead of the one that started it", async () => {
    say(4, "human", "how is @shop/U3 going?");
    say(5, "human", "and @shop/U3 again");
    say(6, "human", "about @shop/U30 only");
    await mount(2);
    expect(panel()).toBeNull();
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/5");
    expect(panel()!.textContent).toContain("again");
    expect(composer().value).toBe("@shop/U3 ");
  });

  it("falls back to the conversation whose proposal started the unit", async () => {
    say(2, "watchman", "Here is the plan.");
    await mount(2);
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/2");
    expect(panel()!.textContent).toContain("Here is the plan.");
  });

  it("creates a new conversation on first send, shows the reply on the unit page, and returns to it", async () => {
    await mount(null);
    await click("Ask the watch");
    expect(composer().value).toBe("@shop/U3 ");
    expect(posts).toEqual([]);
    await send("@shop/U3 why is it stuck?");
    expect(posts).toEqual([{ path: "/api/threads", method: "POST", body: { message: "@shop/U3 why is it stuck?" } }]);
    expect(panel()!.textContent).toContain("Looking at it now.");
    expect(location.pathname).toBe("/p/shop/u/3");
    await click("Close ask the watch");
    expect(panel()).toBeNull();
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/9");
  });

  it("returns to the conversation sent to even when the message dropped the mention", async () => {
    await mount(null);
    await click("Ask the watch");
    await send("a question with no mention");
    await click("Close ask the watch");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/9");
  });

  it("returns to a new conversation whose only mention is one of the unit's runs", async () => {
    await mount(null);
    await click("Ask the watch");
    await send("@shop/U3.1 what failed in that attempt?");
    await click("Close ask the watch");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/9");
  });

  it("keeps to the conversation sent to until a newer message elsewhere mentions the unit", async () => {
    say(4, "human", "@shop/U3 older");
    say(5, "human", "@shop/U3 newer");
    await mount(null);
    await click("Ask the watch");
    await send("About proposal 7: smaller please");
    await click("Close ask the watch");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/5");
    await click("Close ask the watch");
    say(6, "human", "@shop/U3 from another tab");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/6");
  });

  it("leaves the caret after the mention, on opening and on switching conversation", async () => {
    say(5, "human", "@shop/U3 earlier");
    await mount(null);
    await click("Ask the watch");
    expect([composer().selectionStart, composer().selectionEnd]).toEqual([9, 9]);
    await click("New conversation");
    expect([composer().selectionStart, composer().selectionEnd]).toEqual([9, 9]);
  });

  it("starts a new conversation on request", async () => {
    say(5, "human", "@shop/U3 earlier");
    await mount(null);
    await click("Ask the watch");
    await click("New conversation");
    expect(panel()!.textContent).not.toContain("earlier");
    await send("@shop/U3 fresh");
    expect(posts.map((p) => p.path)).toEqual(["/api/threads"]);
    expect(talkLink()).toBe("/talk/9");
  });

  it("applies and edits a proposal, and cancels a queued message", async () => {
    say(5, "watchman", "Proposal for @shop/U3");
    say(5, "human", "waiting");
    queued = [2];
    proposals = [{ id: 7, threadId: 5, messageId: 1, state: "pending", body: { summary: "Add a retry" }, result: null }];
    await mount(null);
    await click("Ask the watch");
    expect(panel()!.textContent).toContain("the watchman is replying");
    await click("Go");
    await click("cancel");
    expect(posts.map((p) => `${p.method} ${p.path}`)).toEqual(["POST /api/proposals/7/apply", "DELETE /api/threads/5/messages/2"]);
    await click("Edit");
    expect(composer().value).toBe("About proposal 7: ");
  });

  it("stops the reply and puts the withdrawn text back ahead of what was already typed", async () => {
    say(5, "human", "@shop/U3 fix the\nretry loop");
    turnId = 11;
    await mount(null);
    await click("Ask the watch");
    await type("and add a test");
    await click("Stop and edit");
    expect(posts.map((p) => `${p.method} ${p.path}`)).toEqual(["POST /api/watchman-turns/11/withdraw"]);
    expect(composer().value).toBe("@shop/U3 fix the\nretry loop\n\nand add a test");
    expect(panel()!.querySelector(".talk-msg")).toBeNull();
    expect(button("Stop and edit")).toBeUndefined();
  });

  it("says it was too late when the reply finished first, and leaves the composer alone", async () => {
    say(5, "human", "@shop/U3 early");
    turnId = 11;
    finished = true;
    await mount(null);
    await click("Ask the watch");
    await type("typed");
    await click("Stop and edit");
    expect(panel()!.textContent).toContain("too late");
    expect(panel()!.textContent).toContain("early");
    expect(composer().value).toBe("typed");
  });

  it("returns a cancelled queued message to the composer without losing what was typed", async () => {
    say(5, "human", "@shop/U3 first");
    say(5, "human", "line one\nline two");
    turnId = 11;
    queued = [2];
    await mount(null);
    await click("Ask the watch");
    await type("draft");
    queued = [];
    await click("cancel");
    expect(composer().value).toBe("line one\nline two\n\ndraft");
    expect(panel()!.textContent).not.toContain("line two" + "queued");
    expect(panel()!.querySelectorAll(".talk-msg")).toHaveLength(1);
  });
});

describe("Ask the watch on a project page", () => {
  const visit = async () => {
    history.pushState(null, "", "/p/shop");
    await act(async () => root.render(createElement(Project, { id: "shop" })));
    await flush();
  };

  it("opens and closes the panel from the project page", async () => {
    await visit();
    expect(panel()).toBeNull();
    await click("Ask the watch");
    expect(panel()!.getAttribute("aria-label")).toBe("Ask the watch");
    expect(panel()!.open).toBe(true);
    await click("Close ask the watch");
    expect(panel()).toBeNull();
  });

  it("starts a new conversation about the project, saved only on the first send", async () => {
    await visit();
    await click("Ask the watch");
    expect(composer().value).toBe("@shop ");
    expect([composer().selectionStart, composer().selectionEnd]).toEqual([6, 6]);
    expect(talkLink()).toBe("/talk?say=%40shop%20");
    expect(panel()!.textContent).toContain("Ask the watchman about this project.");
    expect(posts).toEqual([]);
    await send("@shop how far along is it?");
    expect(posts).toEqual([{ path: "/api/threads", method: "POST", body: { message: "@shop how far along is it?" } }]);
    expect(location.pathname).toBe("/p/shop");
  });

  it("opens the latest conversation that mentions the project or one of its units", async () => {
    projectOrigin = 2;
    say(4, "human", "@shop older");
    say(5, "human", "@shop/U3 newer");
    say(6, "human", "@shop-two elsewhere");
    await visit();
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/5");
    await click("New conversation");
    expect(composer().value).toBe("@shop ");
  });

  it("falls back to the conversation the project came from, not another one linked to it", async () => {
    projectOrigin = 2;
    await visit();
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/2");
  });

  it("returns to the conversation sent to until a newer mention exists", async () => {
    await visit();
    await click("Ask the watch");
    await send("a question with no mention");
    await click("Close ask the watch");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/9");
    await click("Close ask the watch");
    say(6, "human", "@shop from another tab");
    await click("Ask the watch");
    expect(talkLink()).toBe("/talk/6");
  });
});
