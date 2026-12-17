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
});
