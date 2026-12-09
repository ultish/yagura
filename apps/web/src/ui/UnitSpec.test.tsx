// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProposedUnits } from "./Conversation";
import { UnitSpec } from "./UnitSpec";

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

const YAML = ["stages:", "  - build", "", "build:", "    script:", '      - echo "@user *.js `x`"', "      - make"].join("\n");
const draw = (props: Parameters<typeof UnitSpec>[0]) => act(() => root.render(createElement(UnitSpec, props)));

describe("UnitSpec", () => {
  it("shows a fenced YAML file in the goal as a code block, character for character", () => {
    draw({ goal: `Write this file:\n\`\`\`yaml\n${YAML}\n\`\`\`\nThen commit.`, acceptance: ["done"], context: [] });
    const code = host.querySelector("pre code");
    expect(code?.textContent).toBe(YAML);
  });

  it("shows a fenced block in a context item, and the plain items beside it", () => {
    draw({ goal: "g", acceptance: [], context: ["why now", `the file:\n\`\`\`yaml\n${YAML}\n\`\`\``] });
    expect(host.querySelector("pre code")?.textContent).toBe(YAML);
    expect(host.textContent).toContain("why now");
  });

  it("shows acceptance given as outcome objects", () => {
    draw({ goal: "g", acceptance: [{ outcome: "it builds", proof: "pnpm build" }], context: [] });
    expect(host.textContent).toContain("it builds");
  });

  it("says when there is no context", () => {
    draw({ goal: "g", acceptance: ["a"], context: [] });
    expect(host.textContent).toContain("none written");
  });
});

describe("ProposedUnits", () => {
  it("lets the developer read each proposed unit's goal, acceptance and context before Go", () => {
    act(() =>
      root.render(
        createElement(ProposedUnits, {
          prefix: "proj",
          units: [
            { key: "a", title: "Add CI", goal: `Write:\n\`\`\`yaml\n${YAML}\n\`\`\``, acceptance: ["ci passes"], context: ["use gitlab"] },
            { key: "b", goal: "Second goal" },
          ],
        }),
      ),
    );
    const units = host.querySelectorAll("details.proposed-unit");
    expect(units).toHaveLength(2);
    expect(units[0]!.querySelector("summary")!.textContent).toBe("proj + Add CI");
    expect(units[0]!.querySelector("pre code")!.textContent).toBe(YAML);
    expect(units[0]!.textContent).toContain("ci passes");
    expect(units[0]!.textContent).toContain("use gitlab");
    expect(units[1]!.querySelector("summary")!.textContent).toBe("proj + Second goal");
  });
});

describe("ProposedUnits", () => {
  it("lets the developer read each proposed unit's goal, acceptance and context before Go", () => {
    act(() =>
      root.render(
        createElement(ProposedUnits, {
          prefix: "proj",
          units: [
            { key: "a", title: "Add CI", goal: `Write:\n\`\`\`yaml\n${YAML}\n\`\`\``, acceptance: ["ci passes"], context: ["use gitlab"] },
            { key: "b", goal: "Second goal" },
          ],
        }),
      ),
    );
    const units = host.querySelectorAll("details.proposed-unit");
    expect(units).toHaveLength(2);
    expect(units[0]!.querySelector("summary")!.textContent).toBe("proj + Add CI");
    expect(units[0]!.querySelector("pre code")!.textContent).toBe(YAML);
    expect(units[0]!.textContent).toContain("ci passes");
    expect(units[0]!.textContent).toContain("use gitlab");
    expect(units[1]!.querySelector("summary")!.textContent).toBe("proj + Second goal");
  });
});
