// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const PANELS = ["talk-side", "unit-facts"];

function mount(cls: string): HTMLElement {
  const el = document.createElement("div");
  el.className = cls;
  document.body.append(el);
  return el;
}

describe("sticky side panels scroll without their own scrollbars", () => {
  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
    document.head.append(style);
  });

  it.each(PANELS)("%s clips sideways, still scrolls vertically, hides its scrollbar", (cls) => {
    const css = getComputedStyle(mount(cls));
    expect(css.overflowX).toBe("hidden");
    expect(css.overflowY).toBe("auto");
    expect(css.getPropertyValue("scrollbar-width")).toBe("none");
  });

  it("the stylesheet hides the webkit scrollbar of those panels", () => {
    const sheet = [...document.styleSheets].flatMap((s) => [...s.cssRules]);
    const hidden = sheet
      .filter((r): r is CSSStyleRule => "selectorText" in r)
      .filter((r) => r.selectorText.includes("::-webkit-scrollbar") && r.style.display === "none")
      .map((r) => r.selectorText);
    for (const cls of PANELS) expect(hidden.join(",")).toContain(`.${cls}::-webkit-scrollbar`);
  });

  it("long unbroken text in the ledger wraps instead of widening it", () => {
    const css = getComputedStyle(mount("talk-side talk-ledger"));
    expect(css.overflowWrap).toBe("anywhere");
  });
});
