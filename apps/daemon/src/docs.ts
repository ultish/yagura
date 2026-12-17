import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { Marked } from "marked";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url)));

const LLMS = `# yagura

> Agent orchestration for long-running engineering projects. A daemon plans work into units, runs coding agents in isolated git worktrees, verifies their output with evidence it captures itself, and lands what is proven. This instance can be driven over its HTTP API.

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

// Served without the token: all of it is public in the repository, so none of it may carry instance data.
export function serveDocs(app: Hono): void {
  app.get("/docs/api", (c) =>
    c.body(render(read("api.md").toString()), 200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    }),
  );
  app.get("/docs/api.md", (c) => c.body(new Uint8Array(read("api.md")), 200, { "content-type": "text/markdown; charset=utf-8" }));
  app.get("/docs/api.wadl", (c) => c.body(new Uint8Array(read("api.wadl")), 200, { "content-type": "application/xml; charset=utf-8" }));
  app.get("/llms.txt", (c) => c.text(LLMS, 200, { "content-type": "text/plain; charset=utf-8" }));
}
