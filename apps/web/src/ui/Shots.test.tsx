// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Shot, UnitShots } from "../lib/shots";
import { ScreensTab, ShotStrip } from "./Shots";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const shot = (subject: string, variant: string, change: Shot["change"], id: number, before: number | null = id + 100): Shot => ({
  name: `${subject}-${variant}.png`,
  subject,
  variant,
  change,
  percent: change === "new" ? null : change === "changed" ? 12.4 : 0,
  top: 0,
  after: id,
  before,
  runId: 1,
  attemptId: 7,
});
const data: UnitShots = {
  comparing: 0,
  shots: [shot("map", "dark", "new", 1, null), shot("slider", "dark", "changed", 2), shot("slider", "light", "changed", 3), shot("card", "dark", "same", 4)],
};

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = (node: ReactNode) => act(() => root.render(node));
const thumbs = () => [...host.querySelectorAll(".shot b")].map((b) => b.textContent);
const press = (text: string) => act(() => [...host.querySelectorAll("button")].find((b) => b.textContent!.includes(text))!.click());

it("puts one picture per subject on the card, and compares every version", () => {
  show(<ShotStrip data={data} tab="/p/p/u/1?tab=screens" />);
  expect(thumbs()).toEqual(["map", "slider"]);
  expect(host.textContent).toContain("and 1 more version");
  expect(host.textContent).toContain("Screenshots: 2 clearly changed, 1 with no earlier picture, 1 look the same. See all 4");
  press("slider");
  const dialog = () => host.querySelector("dialog")!.textContent;
  expect(dialog()).toContain("slider, dark");
  expect(dialog()).toContain("2 of 3");
  expect(host.querySelectorAll(".shot-frame")).toHaveLength(2);
  press("Next");
  expect(dialog()).toContain("slider, light");
  press("Next");
  expect(dialog()).toContain("There is no earlier picture of this screen");
});

it("shows nothing on the card of a unit without screenshots", () => {
  show(<ShotStrip data={{ shots: [], comparing: 0 }} tab="" />);
  expect(host.innerHTML).toBe("");
});

it("folds away the pictures that look the same", () => {
  show(<ScreensTab data={data} />);
  expect(thumbs()).toEqual(["map", "slider", "slider"]);
  expect(host.querySelector("summary")!.textContent).toBe("Look the same (1)");
});
