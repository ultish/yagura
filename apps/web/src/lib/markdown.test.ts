// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe("Markdown tables", () => {
  it("draws a table between paragraphs, with formatting inside cells", () => {
    const out = html("Checked:\n| Outcome | Run |\n|---|---:|\n| `styles: ok` | **3091** |\n| Docs | |\n\nDone.");
    expect(out).toMatch(/^<div class="md"><p>Checked:<\/p><div class="md-table"><table>/);
    expect(out).toContain("<th>Outcome</th>");
    expect(out).toContain('<td><code>styles: ok</code></td><td style="text-align:right"><b>3091</b></td>');
    expect(out).toContain('<td>Docs</td><td style="text-align:right"></td>');
    expect(out).toMatch(/<\/table><\/div><p>Done\.<\/p><\/div>$/);
  });

  it("reads tables without outer pipes, keeps an escaped pipe, and fits rows to the header", () => {
    const out = html("a | b\n--- | ---\n`x \\| y` | 2 | extra\nonly |");
    expect(out).toContain("<tr><td><code>x | y</code></td><td>2</td></tr><tr><td>only</td><td></td></tr>");
    expect(out).not.toContain("extra");
  });

  it("leaves pipes in ordinary text and code blocks alone", () => {
    expect(html("run a | b\nthen c")).toBe('<div class="md"><p>run a | b then c</p></div>');
    expect(html("```\n| a |\n|---|\n```")).not.toContain("<table>");
  });
});
