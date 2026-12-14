// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { DisagreeForm } = await import("./Disagree");

let offered: object;
let posted: unknown[] = [];
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  posted = [];
  vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
    if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
    const body = init?.method === "POST" ? { delivery: "Given to the unit lead." } : offered;
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const open = async () => {
  await act(async () =>
    root.render(
      createElement(DisagreeForm, { unit: { projectId: "p", seq: 1 }, options: [{ ref: "a1:chose:0", text: "used floor" }], where: true, onDone: () => {} }),
    ),
  );
  return [...host.querySelectorAll<HTMLInputElement>('input[name$="-then"]')].map((i) => [i.parentElement!.textContent, i.checked]);
};

const submit = async () => {
  const why = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(why, "round half up");
    why.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector("form")!.requestSubmit());
};

describe("the disagree form", () => {
  it("selects fixing it in this unit where the daemon offers that, says what will happen, and reports what did", async () => {
    offered = { choices: ["fix", "note"], fix: "The unit lead is woken to act on it." };
    expect(await open()).toEqual([
      ["Fix it in this unit. The unit lead is woken to act on it.", true],
      ["Only record it: later verifiers of this repo read it as context", false],
    ]);
    await submit();
    expect(posted).toEqual([{ ref: "a1:chose:0", about: "used floor", reason: "round half up", action: "fix" }]);
    expect(host.textContent).toContain("Given to the unit lead.");
  });

  it("offers the follow-up unit on a finished unit", async () => {
    offered = { choices: ["follow-up", "note"], fix: null };
    expect(await open()).toEqual([
      ["Plan a follow-up unit that fixes it forward (trunk is never rewritten)", true],
      ["Only record it: later verifiers of this repo read it as context", false],
    ]);
    await submit();
    expect(posted).toEqual([expect.objectContaining({ action: "follow-up" })]);
  });
});
