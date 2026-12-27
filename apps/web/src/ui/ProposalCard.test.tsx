// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProposalCard } from "./Conversation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

type Card = Parameters<typeof ProposalCard>[0]["p"];
const draw = (over: Partial<Card>) =>
  act(() =>
    root.render(
      createElement(ProposalCard, {
        p: { id: 3, body: { summary: "s" }, state: "pending", result: null, ...over } as Card,
        onEdit: () => {},
      }),
    ),
  );
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);

describe("ProposalCard", () => {
  it("offers Go, Edit and Discard while the proposal waits", () => {
    draw({});
    expect(buttons()).toEqual(["Go", "Edit", "Discard"]);
  });

  it("says which proposal replaced it and offers no buttons", () => {
    draw({ state: "discarded", result: { reason: "replaced by proposal 4", replacedBy: 4 } });
    expect(host.textContent).toContain("Replaced by proposal 4");
    expect(buttons()).toEqual([]);
  });

  it("claims no replacement for a proposal the developer discarded", () => {
    draw({ state: "discarded", result: { reason: "" } });
    expect(host.textContent).not.toContain("Replaced");
    expect(buttons()).toEqual([]);
  });

  const drawProject = (project: object) => draw({ body: { summary: "s", projects: [{ id: "tidy", goal: "Keep the repo tidy", ...project }] } });

  it("draws a project with no done condition as one that stays open", () => {
    drawProject({});
    expect(host.textContent).toContain("Keep the repo tidy");
    expect(host.textContent).toContain("stays open until you close it");
    expect(host.textContent).not.toContain("done when");
    expect(buttons()).toEqual(["Go", "Edit", "Discard"]);
  });

  it("shows the done condition of a project that closes itself", () => {
    drawProject({ predicate: "the lint is clean" });
    expect(host.textContent).toContain("done when: the lint is clean");
    expect(host.textContent).not.toContain("stays open until you close it");
  });

  it("shows both for a standing project with a done condition", () => {
    drawProject({ predicate: "the lint is clean", standing: true });
    expect(host.textContent).toContain("done when: the lint is clean");
    expect(host.textContent).toContain("stays open until you close it");
  });
});
