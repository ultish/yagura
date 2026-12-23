// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { ProjectDetail } from "../api";
import { Beacons } from "../scene/Beacons";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function draw(count: number) {
  const units = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    seq: i + 1,
    after: [],
    type: "work",
    state: i < 4 ? "merged" : "waiting",
    repoId: "r",
    title: `Unit ${i + 1}`,
    attempts: [],
  }));
  const d = {
    project: { id: "p" },
    repos: [{ id: "r", defaultBranch: "trunk" }],
    units,
    deps: [],
    gates: [],
    waiting: [],
    elsewhere: [],
    lastLanded: null,
    lastActivityAt: "2026-09-27T00:00:00Z",
  } as unknown as ProjectDetail;
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(createElement(Beacons, { d, now: 0 })));
  const name = [...host.querySelectorAll("text")].find((t) => t.textContent === "trunk")!;
  const castleTop = Number(/translate\(\d+ (-?\d+)\)/.exec(name.parentElement!.getAttribute("transform")!)![1]);
  const viewHeight = Number(host.querySelector("svg")!.getAttribute("viewBox")!.split(" ")[3]);
  const hill = host.querySelector("path.keep-hill")?.getAttribute("d") ?? null;
  act(() => root.unmount());
  return { castleTop, viewHeight, hill };
}

const ys = (path: string) => [...path.matchAll(/(-?\d+(?:\.\d+)?)[ ,](-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[2]));

describe("the keep on the beacon diagram", () => {
  it("stays beside the first rows however many units the view holds", () => {
    expect(draw(3).castleTop).toBe(32);
    expect(draw(8).castleTop).toBe(32);
    expect(draw(22).castleTop).toBe(32);
  });

  it("stands on a hill that reaches from its base down to the ridge of a tall view", () => {
    const { viewHeight, hill } = draw(22);
    expect(viewHeight).toBe(1352);
    expect(Math.min(...ys(hill!))).toBeLessThanOrEqual(32 + 330);
    expect(Math.max(...ys(hill!))).toBeGreaterThanOrEqual(viewHeight - 44);
  });

  it("needs no hill when the view is short", () => {
    expect(draw(3).hill).toBeNull();
  });
});
