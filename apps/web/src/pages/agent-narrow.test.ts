// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let sheet: CSSStyleSheet;
beforeAll(() => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
  sheet = style.sheet!;
});

const rule = (selector: string, inMedia: boolean) => {
  const scan = (rules: CSSRuleList, media: boolean): CSSStyleRule | undefined => {
    for (const r of [...rules]) {
      if ("selectorText" in r && (r as CSSStyleRule).selectorText.split(/,\s*/).includes(selector) && media === inMedia) return r as CSSStyleRule;
      if ("media" in r && "cssRules" in r && /max-width: 640px/.test((r as CSSMediaRule).media.mediaText)) {
        const hit = scan((r as CSSMediaRule).cssRules, true);
        if (hit) return hit;
      }
    }
  };
  return scan(sheet.cssRules, false);
};

describe("agent page on a phone", () => {
  it("keeps 36px side padding on desktop and trims it under 640px", () => {
    for (const sel of [".agent-pad", ".agent-log"]) {
      expect(rule(sel, false)?.style.getPropertyValue("padding-inline")).toBe("36px");
      expect(rule(sel, true)?.style.getPropertyValue("padding-inline")).toBe("14px");
    }
    expect(rule(".page-head.wide", true)?.style.getPropertyValue("padding-inline")).toBe("14px");
  });

  it("keeps the side panel's 300px minimum and left border on desktop, drops both on a phone", () => {
    const desktop = rule(".agent-side", false)!.style;
    expect(desktop.getPropertyValue("min-width")).toBe("300px");
    expect(desktop.getPropertyValue("border-left")).toContain("1px solid");
    const phone = rule(".agent-side", true)!.style;
    expect(phone.getPropertyValue("min-width")).toBe("0");
    expect(phone.getPropertyValue("border-left")).toMatch(/none|0/);
    expect(phone.getPropertyValue("flex")).toContain("100%");
  });
});
