// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageHead } from "./PageHead";

const observers = new Set<FakeResizeObserver>();
class FakeResizeObserver {
  targets: Element[] = [];
  constructor(private cb: () => void) {
    observers.add(this);
  }
  observe(el: Element) {
    this.targets.push(el);
    this.cb();
  }
  disconnect() {
    observers.delete(this);
  }
}
const resize = (el: Element, height: number) => {
  el.getBoundingClientRect = () => ({ height }) as DOMRect;
  act(() => observers.forEach((o) => o.targets.includes(el) && (o as unknown as { cb: () => void }).cb()));
};
const pinned = () => getComputedStyle(document.documentElement).getPropertyValue("--head-h");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("PageHead", () => {
  it("publishes its height as --head-h so what pins below it starts where it ends, and follows it as it grows", () => {
    act(() => root.render(createElement(PageHead, null, createElement("h1", null, "U7"))));
    const head = host.querySelector(".page-head")!;
    expect(head.textContent).toBe("U7");
    resize(head, 84);
    expect(pinned()).toBe("84px");
    resize(head, 120);
    expect(pinned()).toBe("120px");
  });

  it("takes its height back when the page leaves, so a list page pins nothing under the nav", () => {
    act(() => root.render(createElement(PageHead, null, "U7")));
    resize(host.querySelector(".page-head")!, 84);
    act(() => root.render(createElement("main", null, "Projects")));
    expect(pinned()).toBe("");
  });
});
