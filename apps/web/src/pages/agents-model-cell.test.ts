// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

describe("the Agents Model cell", () => {
  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(__dirname, "../theme.css"), "utf8");
    document.head.append(style);
  });

  it("wraps a long model name instead of running on into the Cost column", () => {
    const td = document.createElement("td");
    td.className = "tbl-dim tbl-model";
    document.body.append(td);
    const css = getComputedStyle(td);
    expect(css.whiteSpace).toBe("normal");
    expect(css.overflowWrap).toBe("anywhere");
  });

  it("other dim cells stay on one line", () => {
    const td = document.createElement("td");
    td.className = "tbl-dim";
    document.body.append(td);
    expect(getComputedStyle(td).whiteSpace).toBe("nowrap");
  });
});
