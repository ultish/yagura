import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Context, Hono } from "hono";
import type { Bootstrap } from "@yagura/core";
import { Marked } from "marked";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url)));

const llms = (here: Here) => `# yagura

> Agent orchestration for long-running engineering projects. A daemon plans work into units, runs coding agents in isolated git worktrees, verifies their output with evidence it captures itself, and lands what is proven. This instance can be driven over its HTTP API.

## This instance

- Base address: ${here.origin}
- ${tokenLine(here)}

## Authentication

A daemon that listens only on this machine (127.0.0.1, localhost or ::1) needs no token. One that listens on any other address needs a token on every /api/ route, unless its operator turned authentication off. Send it as the header "Authorization: Bearer <token>", or as the query parameter "token". The person who runs the daemon has the token. The documents below never need it.

## Documentation

- [HTTP API reference, as a web page](/docs/api): every route, and a walkthrough from a first request to merged work
- [HTTP API reference, as Markdown](/docs/api.md): the same text, the better choice for a language model
- [HTTP API, as WADL](/docs/api.wadl): the routes in machine-readable form
`;

// GitHub's heading anchors, which the links inside api.md are written against.
function slugger() {
  const seen = new Map<string, number>();
  return (heading: string) => {
    const base = heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}

const STYLE = `
:root { color-scheme: light dark; }
body { max-width: 52rem; margin: 0 auto; padding: 1rem; font: 16px/1.55 system-ui, sans-serif; overflow-wrap: break-word; }
pre, table { overflow-x: auto; }
pre { padding: 0.75rem; border: 1px solid GrayText; border-radius: 6px; }
code { font-family: ui-monospace, monospace; font-size: 0.9em; }
table { display: block; border-collapse: collapse; }
th, td { border: 1px solid GrayText; padding: 0.3rem 0.6rem; text-align: left; vertical-align: top; }
`;

interface Here {
  origin: string;
  tokenRequired: boolean;
}

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::([0-9]{1,5}))?$/;

function tokenLine({ tokenRequired }: Here): string {
  return tokenRequired
    ? "A token is required on every /api/ route of this instance. Ask the person who runs it. This document never contains it."
    : "A token is not required on any /api/ route of this instance (it listens only on this machine, or authentication is off).";
}

// Host and X-Forwarded-Proto are the caller's own words, so only a strictly shaped host and an exact scheme are used; anything else falls back to the loopback address.
function hereFor(c: Context, boot: Pick<Bootstrap, "port" | "httpsCert" | "httpsKey">, tokenRequired: boolean): Here {
  const host = c.req.header("host")?.trim();
  const port = host && HOST.exec(host)?.[1];
  const ok = host && HOST.test(host) && (!port || (Number(port) >= 1 && Number(port) <= 65535));
  const own = boot.httpsCert && boot.httpsKey ? "https" : "http";
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const scheme = forwarded === "http" || forwarded === "https" ? forwarded : own;
  return { origin: `${scheme}://${ok ? host : `127.0.0.1:${boot.port}`}`, tokenRequired };
}

const DEFAULT_ORIGIN = "http://127.0.0.1:7300";
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function personalise(markdown: string, here: Here): string {
  const note = `This instance is at \`${here.origin}\`. ${tokenLine(here)}`;
  return markdown.replace("By default the daemon listens on `http://127.0.0.1:7300`.", note).replaceAll(DEFAULT_ORIGIN, here.origin);
}

function personaliseWadl(wadl: string, here: Here): string {
  const doc = `  <doc xml:lang="en" title="This instance">${xml(`Base address ${here.origin}. ${tokenLine(here)}`)}</doc>\n`;
  return wadl.replace(`  <resources base="${DEFAULT_ORIGIN}/">`, `${doc}  <resources base="${here.origin}/">`).replaceAll(DEFAULT_ORIGIN, here.origin);
}

function render(markdown: string): string {
  const slug = slugger();
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        return `<h${depth} id="${slug(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
    },
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>yagura HTTP API</title>
<style>${STYLE}</style>
</head>
<body>
${marked.parse(markdown, { async: false })}</body>
</html>
`;
}

// Served without the token. The text is public in the repository; the only instance data added is the address the caller used to reach it and whether /api/ needs a token.
export function serveDocs(app: Hono, opts: { boot: Bootstrap; tokenRequired: boolean }): void {
  const here = (c: Context) => hereFor(c, opts.boot, opts.tokenRequired);
  app.get("/docs/api", (c) =>
    c.body(render(personalise(read("api.md").toString(), here(c))), 200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    }),
  );
  app.get("/docs/api.md", (c) => c.body(personalise(read("api.md").toString(), here(c)), 200, { "content-type": "text/markdown; charset=utf-8" }));
  app.get("/docs/api.wadl", (c) => c.body(personaliseWadl(read("api.wadl").toString(), here(c)), 200, { "content-type": "application/xml; charset=utf-8" }));
  app.get("/llms.txt", (c) => c.text(llms(here(c)), 200, { "content-type": "text/plain; charset=utf-8" }));
}
