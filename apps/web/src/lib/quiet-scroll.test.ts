// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const SIDES = ["talk-side"];
const FACTS = ["unit-facts"];

function mount(cls: string): HTMLElement {
  const el = document.createElement("div");
  el.className = cls;
  document.body.append(el);
  return el;
}

const rules = () => [...document.styleSheets].flatMap((s) => [...s.cssRules]).filter((r): r is CSSStyleRule => "selectorText" in r);

describe("the talk page scrolls inside its panes, each with a visible scrollbar", () => {
  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
    document.head.append(style);
  });

  it("main.talk fills the viewport below the nav and does not scroll the page", () => {
    const main = document.createElement("main");
    main.className = "talk";
    document.body.append(main);
    const css = getComputedStyle(main);
    expect(css.height).toBe("calc(100vh - var(--nav-h))");
    expect(css.overflow).toBe("hidden");
  });

  it("the conversation pane is the middle scroller", () => {
    const css = getComputedStyle(mount("talk-pane"));
    expect(css.overflowY).toBe("auto");
    expect(css.overflowX).toBe("hidden");
    expect(css.getPropertyValue("scrollbar-width")).not.toBe("none");
  });

  it.each(SIDES)("%s scrolls on its own with a visible scrollbar", (cls) => {
    const css = getComputedStyle(mount(cls));
    expect(css.overflowX).toBe("hidden");
    expect(css.overflowY).toBe("auto");
    expect(css.getPropertyValue("scrollbar-width")).not.toBe("none");
  });

  it("no rule hides the scrollbar of the talk panels", () => {
    const hiding = rules().filter(
      (r) =>
        r.selectorText.includes("talk") &&
        (r.style.getPropertyValue("scrollbar-width") === "none" || (r.selectorText.includes("::-webkit-scrollbar") && r.style.display === "none")),
    );
    expect(hiding.map((r) => r.selectorText)).toEqual([]);
  });

  it.each(FACTS)("%s scrolls on its own with a visible scrollbar", (cls) => {
    const css = getComputedStyle(mount(cls));
    expect(css.overflowX).toBe("hidden");
    expect(css.overflowY).toBe("auto");
    expect(css.getPropertyValue("scrollbar-width")).not.toBe("none");
  });

  it("no rule hides the scrollbar of the unit facts panel", () => {
    const hiding = rules().filter(
      (r) =>
        r.selectorText.includes("unit-facts") &&
        (r.style.getPropertyValue("scrollbar-width") === "none" || (r.selectorText.includes("::-webkit-scrollbar") && r.style.display === "none")),
    );
    expect(hiding.map((r) => r.selectorText)).toEqual([]);
  });

  it("the unit page is capped by --page-max-wide in px, centred, and wider than --page-max", () => {
    const main = document.createElement("main");
    main.className = "story";
    document.body.append(main);
    const css = getComputedStyle(main);
    expect(css.maxWidth).toBe("var(--page-max-wide)");
    expect(`${css.marginLeft} ${css.marginRight} ${css.marginInline}`).toMatch(/auto/);
    const root = rules().find((r) => r.selectorText === ":root" && r.style.getPropertyValue("--page-max-wide"));
    const wide = root!.style.getPropertyValue("--page-max-wide").trim();
    expect(wide).toMatch(/^\d+px$/);
    expect(parseInt(wide)).toBeGreaterThan(1320);
  });

  it("the narrow toolbar is a plain flex child of main.talk, not sticky with an offset", () => {
    const main = document.createElement("main");
    main.className = "talk";
    const bar = document.createElement("div");
    bar.className = "talk-bar";
    main.append(bar);
    document.body.append(main);
    const css = getComputedStyle(bar);
    expect(css.position).not.toBe("sticky");
    expect(css.top).not.toBe("var(--nav-h)");
  });

  it("long unbroken text in the ledger wraps instead of widening it", () => {
    const css = getComputedStyle(mount("talk-side talk-ledger"));
    expect(css.overflowWrap).toBe("anywhere");
  });
});
