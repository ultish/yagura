// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BellItem, ProjectSummary } from "../api";
import { Watch, WatchStrip } from "../scene/Watch";
import { BellRow } from "./rows";
import { Table, TableRow } from "./Table";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  history.replaceState(null, "", "/");
  window.scrollTo = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: ReactNode) => act(() => root.render(node));
const here = () => location.pathname + location.search;
function click(el: Element, init: MouseEventInit = {}): boolean {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  let taken = false;
  const after = (ev: Event) => {
    taken = ev.defaultPrevented;
    ev.preventDefault();
  };
  window.addEventListener("click", after, { once: true });
  act(() => void el.dispatchEvent(e));
  return taken;
}

function followsLikeALink(a: Element, to: string) {
  expect(a.getAttribute("href")).toBe(to);
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
    expect(click(a, modifier)).toBe(false);
    expect(here()).toBe("/");
  }
  expect(click(a)).toBe(true);
  expect(here()).toBe(to);
  history.replaceState(null, "", "/");
}

const summary = (id: string): ProjectSummary =>
  ({
    project: { id, name: id, state: "active", goal: "g", after: [], createdAt: "2026-01-01T00:00:00Z", closedAt: null, mergePolicy: "manual" },
    workCounts: {},
    running: 0,
    planning: false,
    maxInFlight: 2,
    openGates: 0,
    blocked: 0,
    lastLanded: null,
    lastActivityAt: "2026-09-27T00:00:00Z",
    summary: null,
    costUsd: 0,
    budgetUsd: null,
  }) as unknown as ProjectSummary;

describe("the home page's towers", () => {
  it("are links to their project, in the scene and in the collapsed strip", () => {
    render(createElement(Watch, { projects: [summary("alpha")], now: 0 }));
    const tower = host.querySelector("svg a")!;
    expect(tower.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(tower.querySelector("rect")).not.toBeNull();
    followsLikeALink(tower, "/p/alpha");

    render(createElement(WatchStrip, { projects: [summary("alpha")], now: 0 }));
    followsLikeALink(host.querySelector("a")!, "/p/alpha");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("the home page's signal arcs", () => {
  it("draw an arc between two towers when a unit waits on another project's unit", () => {
    const b = { ...summary("beta"), unitWaits: [{ seq: 2, on: { projectId: "alpha", seq: 3 } }] } as ProjectSummary;
    render(createElement(Watch, { projects: [summary("alpha"), b], now: 0 }));
    expect(host.querySelectorAll("path.signal")).toHaveLength(1);
    expect(host.querySelector("path.signal + text")?.textContent).toBe("beta waits on alpha/U3");
    expect(host.querySelector("title")?.textContent).toBe("beta waits on alpha/U3");
    render(createElement(Watch, { projects: [summary("alpha"), summary("beta")], now: 0 }));
    expect(host.querySelectorAll("path.signal")).toHaveLength(0);
  });
});

describe("a table row", () => {
  it("leaves a click on the row to its one link, so a modified click is never taken", () => {
    render(
      <Table cols={[{ label: "Name", width: 100 }]}>
        <TableRow linked>
          <td>
            <a href="/p/alpha">alpha</a>
          </td>
        </TableRow>
      </Table>,
    );
    const row = host.querySelector("tr.tbl-row")!;
    expect(click(row.querySelector("td")!)).toBe(false);
    expect(here()).toBe("/");
  });
});

describe("a button that only navigates", () => {
  const find = (text: string) => [...host.querySelectorAll("a, button")].find((e) => e.textContent === text)!;

  it("opens a proposal's conversation from a link, and keeps Go a button", () => {
    const item = { kind: "proposal", id: "p1", proposalId: 4, threadId: 9, threadTitle: "t", summary: "s" } as unknown as BellItem;
    render(createElement(BellRow, { item, showProject: true }));
    expect(find("Open").tagName).toBe("A");
    expect(find("Go").tagName).toBe("BUTTON");
    followsLikeALink(find("Open"), "/talk/9");
    expect(host.querySelector("a a")).toBeNull();
  });

  it("reads a report from a link, and keeps the answers buttons", () => {
    const gate = {
      id: 1,
      kind: "report",
      question: "Done, see thread 12",
      options: ["ok"],
      state: "open",
      answer: null,
      defaultOption: null,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const item = { kind: "gate", id: "g1", projectId: "p", unit: null, gate } as unknown as BellItem;
    render(createElement(BellRow, { item, showProject: true }));
    expect(find("Read").tagName).toBe("A");
    followsLikeALink(find("Read"), "/talk/12");
  });
});

describe("a bell row's buttons", () => {
  const row = (options: string[]) => {
    const gate = { id: 1, kind: "land", question: "Q?", options, state: "open", answer: null, defaultOption: null, createdAt: "2026-01-01T00:00:00Z" };
    const item = { kind: "gate", id: "g1", projectId: "p", unit: null, gate } as unknown as BellItem;
    render(createElement(BellRow, { item, showProject: true }));
    return host.querySelector(".item")!;
  };

  it("drop under the description when the options are long, with their whole text", () => {
    const a = "Land it as it is, then open a follow-up for the flaky retry logic in the scheduler tests";
    const b = "Send it back to the worker with the reviewer's three comments and ask for a second attempt";
    const r = row([a, b]);
    expect(r.classList.contains("stacked")).toBe(true);
    expect([...r.querySelectorAll(".actions .btn")].map((e) => e.textContent)).toEqual([a, b, "Dismiss"]);
  });

  it("stay beside the description when the options are short", () => {
    expect(row(["land", "hold"]).classList.contains("stacked")).toBe(false);
  });
});
