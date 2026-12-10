// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const rule = (selector: string, prop = "") =>
  [...document.styleSheets]
    .flatMap((s) => [...s.cssRules])
    .filter((r): r is CSSStyleRule => "selectorText" in r)
    .filter((r) => r.selectorText === selector)
    .map((r) => r.style)
    .findLast((st) => st.length > 0 && (prop === "" || st.getPropertyValue(prop) !== ""));

describe("the environment page's pinned facts", () => {
  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
    document.head.append(style);
  });

  it("paints over what scrolls beneath it, with a rule along its bottom edge", () => {
    const css = rule(".unit-facts.env-facts")!;
    expect(css.background).toBe("var(--bg)");
    expect(css.getPropertyValue("border-bottom")).toBe("1px solid var(--line)");
  });

  it("stacks above the page's content and below the page head and the nav", () => {
    const z = Number(rule(".unit-facts.env-facts")!.getPropertyValue("z-index"));
    expect(z).toBeGreaterThan(0);
    expect(z).toBeLessThan(Number(rule(".page-head", "z-index")!.getPropertyValue("z-index")));
    expect(Number(rule(".page-head", "z-index")!.getPropertyValue("z-index"))).toBeLessThan(Number(rule(".hdr", "z-index")!.getPropertyValue("z-index")));
  });

  it("pins directly under the nav and page head", () => {
    expect(rule(".unit-facts.env-facts")!.top).toBe("var(--pin-h)");
  });
});
