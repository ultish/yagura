import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { layout, openStore, type Bootstrap } from "@yagura/core";
import { createApp } from "./server.js";

const repoFile = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)));
const DOCS = ["/docs/api", "/docs/api.md", "/docs/api.wadl", "/llms.txt"];

function daemon(webDir: string | null, over: Partial<Bootstrap> = {}, token: string | null = "secret") {
  const home = mkdtempSync(join(tmpdir(), "yagura-docs-"));
  const boot: Bootstrap = { home, skillsDir: "", bind: "0.0.0.0", port: 7300, tokenFile: "", auth: true, ...over };
  return createApp({ db: openStore(layout(boot).db), boot, token, webDir });
}

const fetchDoc = async (app: ReturnType<typeof daemon>, path: string, headers: Record<string, string> = {}) =>
  (await app.request(`http://ignored${path}`, { headers })).text();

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
  ])("serves %s as the repository's text with only this instance's address swapped in", async (path, file, type) => {
    const res = await app.request(path, { headers: { host: "yagura.corp.example.com:7300" } });
    expect(res.headers.get("content-type")).toBe(type);
    const body = await res.text();
    const source = repoFile(file).toString();
    expect(body).toContain("http://yagura.corp.example.com:7300");
    expect(body).not.toContain("127.0.0.1:7300");
    expect(body.replaceAll("http://yagura.corp.example.com:7300", "http://127.0.0.1:7300")).toContain(
      source.slice(source.indexOf("\n", 200), source.indexOf("\n", 200) + 200),
    );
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

describe("the address and token rule the documents state", () => {
  const host = { host: "yagura.corp.example.com:8443" };
  const plain = daemon(null);

  it.each(DOCS)("%s shows the caller's host and port as the base address", async (path) => {
    const text = await fetchDoc(plain, path, host);
    expect(text).toContain("http://yagura.corp.example.com:8443");
    expect(text).not.toContain("127.0.0.1:7300");
  });

  it("puts the address into the WADL's resources base", async () => {
    expect(await fetchDoc(plain, "/docs/api.wadl", host)).toContain('<resources base="http://yagura.corp.example.com:8443/">');
  });

  it("says https when the daemon serves HTTPS", async () => {
    const tls = daemon(null, { httpsCert: "c.pem", httpsKey: "k.pem" });
    for (const path of DOCS) expect(await fetchDoc(tls, path, host)).toContain("https://yagura.corp.example.com:8443");
  });

  it("follows X-Forwarded-Proto behind a reverse proxy, and ignores a bad value", async () => {
    for (const path of DOCS) {
      const text = await fetchDoc(plain, path, { ...host, "x-forwarded-proto": "https" });
      expect(text).toContain("https://yagura.corp.example.com:8443");
      expect(text).not.toContain("http://yagura.corp.example.com");
      expect(await fetchDoc(plain, path, { ...host, "x-forwarded-proto": "javascript" })).toContain("http://yagura.corp.example.com:8443");
    }
  });

  it("states that a token is required, without the token", async () => {
    for (const path of DOCS) {
      const text = await fetchDoc(plain, path, host);
      expect(text).toMatch(/token (is )?required/i);
      expect(text).not.toContain("secret");
    }
  });

  it("states that no token is needed on a loopback bind or with auth off", async () => {
    const loopback = daemon(null, { bind: "127.0.0.1" }, null);
    const authOff = daemon(null, { auth: false }, null);
    for (const app of [loopback, authOff]) for (const path of DOCS) expect(await fetchDoc(app, path, host)).toMatch(/token (is )?not required/i);
  });

  it.each(["", "evil.com/<script>", "a<b>.com", 'x"y.com', "[x]:80", "host:99999999", "a b.com", "a&b.com", "**bold**.com", "`x`.com", "h:1:2"])(
    "never echoes the Host %j and falls back to a safe address",
    async (bad) => {
      for (const path of DOCS) {
        const text = await fetchDoc(plain, path, { host: bad });
        if (bad) expect(text).not.toContain(bad);
        expect(text).toContain("http://127.0.0.1:7300");
      }
    },
  );

  it("falls back when there is no Host header", async () => {
    const res = await plain.fetch(new Request("http://ignored/llms.txt", { headers: {} }));
    expect(await res.text()).toContain("http://127.0.0.1:7300");
  });

  it("still serves the documents without a token", async () => {
    for (const path of DOCS) expect((await plain.request(path, { headers: host })).status).toBe(200);
  });
});

describe("the dashboard beside the documentation", () => {
  it("still answers its own pages", async () => {
    const app = daemon(dashboard());
    for (const path of ["/", "/projects/x", "/docs"]) expect(await (await app.request(path)).text()).toBe("<title>dashboard</title>");
  });
});
