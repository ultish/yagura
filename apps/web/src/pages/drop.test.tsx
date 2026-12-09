// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropButton } from "../ui/DropButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
HTMLDialogElement.prototype.close = function () {
  this.open = false;
};

let sent: { path: string; body: unknown }[];
vi.stubGlobal("fetch", async (path: string, init: { body: string }) => {
  sent.push({ path, body: JSON.parse(init.body) });
  return { ok: true, status: 200, json: async () => ({}) };
});

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((b) => b.textContent === label)!;
const click = async (b: HTMLElement) => {
  await act(async () => b.click());
  await flush();
};

beforeEach(async () => {
  sent = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(DropButton, { projectId: "orders", seq: 3, agent: "worker" })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("DropButton", () => {
  it("asks first, and drops only on the confirmation", async () => {
    await click(button("Drop"));
    expect(sent).toEqual([]);
    const dialog = host.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("stops the worker");

    await click(button("Drop U3", dialog));
    expect(sent).toEqual([{ path: "/api/projects/orders/units/3/cancel", body: { reason: "" } }]);
    expect(dialog.open).toBe(false);
  });

  it("drops nothing when the developer cancels", async () => {
    await click(button("Drop"));
    await click(button("Cancel", host.querySelector("dialog")!));
    expect(sent).toEqual([]);
    expect(host.querySelector("dialog")!.open).toBe(false);
  });
});
