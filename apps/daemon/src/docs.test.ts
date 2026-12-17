import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { layout, openStore, type Bootstrap } from "@yagura/core";
import { createApp } from "./server.js";

const repoFile = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)));
const DOCS = ["/docs/api", "/docs/api.md", "/docs/api.wadl", "/llms.txt"];

function daemon(webDir: string | null) {
  const home = mkdtempSync(join(tmpdir(), "yagura-docs-"));
  const boot: Bootstrap = { home, skillsDir: "", bind: "0.0.0.0", port: 0, tokenFile: "", auth: true };
  return createApp({ db: openStore(layout(boot).db), boot, token: "secret", webDir });
}

function dashboard() {
  const dir = mkdtempSync(join(tmpdir(), "yagura-web-"));
  writeFileSync(join(dir, "index.html"), "<title>dashboard</title>");
  return dir;
}

describe.each([
  ["with the dashboard built", dashboard],
  ["without the dashboard", () => null],
])("documentation addresses %s", (_, web) => {
  const app = daemon(web());

  it("answer without the token while /api still needs it", async () => {
    for (const path of DOCS) expect([path, (await app.request(path)).status]).toEqual([path, 200]);
    for (const path of ["/api/health", "/api/projects"]) expect([path, (await app.request(path)).status]).toEqual([path, 401]);
  });

  it.each([
    ["/docs/api.md", "docs/api.md", "text/markdown; charset=utf-8"],
    ["/docs/api.wadl", "docs/api.wadl", "application/xml; charset=utf-8"],
  ])("serves %s byte for byte", async (path, file, type) => {
    const res = await app.request(path);
    expect(res.headers.get("content-type")).toBe(type);
    expect(Buffer.from(await res.arrayBuffer()).equals(repoFile(file))).toBe(true);
  });

  it("renders the reference as a self-contained page whose in-page links resolve", async () => {
    const res = await app.request("/docs/api");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
    const html = await res.text();
    const headings = repoFile("docs/api.md")
      .toString()
      .replace(/^```[\s\S]*?^```/gm, "")
      .match(/^#{1,6} /gm)!;
    expect(html.match(/<h[1-6] id="/g)).toHaveLength(headings.length);
    expect(html).toContain('<h3 id="get-apihealth"><code>GET /api/health</code></h3>');
    expect(html).toContain("<table>");

    const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]!);
    expect(new Set(ids).size).toBe(ids.length);
    const anchors = [...html.matchAll(/href="#([^"]*)"/g)].map((m) => m[1]!);
    expect(anchors.length).toBeGreaterThan(10);
    expect(anchors.filter((a) => !ids.includes(a))).toEqual([]);

    expect(html).not.toMatch(/<(script|link|img|iframe)\b|@import|url\(/i);
  });

  it("points from /llms.txt to documents this instance serves", async () => {
    const res = await app.request("/llms.txt");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text).toContain("Agent orchestration");
    expect(text).toContain("Authorization: Bearer");
    const links = [...text.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1]!);
    expect(links.sort()).toEqual(["/docs/api", "/docs/api.md", "/docs/api.wadl"]);
  });
});

describe("the dashboard beside the documentation", () => {
  it("still answers its own pages", async () => {
    const app = daemon(dashboard());
    for (const path of ["/", "/projects/x", "/docs"]) expect(await (await app.request(path)).text()).toBe("<title>dashboard</title>");
  });
});
