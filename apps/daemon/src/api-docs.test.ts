import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { layout, openStore, type Bootstrap } from "@yagura/core";
import { createApp } from "./server.js";

const page = readFileSync(fileURLToPath(new URL("../../../docs/api.md", import.meta.url)), "utf8");

function registered(): string[] {
  const boot: Bootstrap = {
    home: mkdtempSync(join(tmpdir(), "yagura-api-docs-")),
    skillsDir: "",
    bind: "127.0.0.1",
    port: 0,
    tokenFile: "",
    auth: true,
  };
  const app = createApp({ db: openStore(layout(boot).db), boot, token: null });
  const routes = app.routes
    .filter((r) => r.path.startsWith("/api/") && !(r.method === "ALL" && r.path.endsWith("*")))
    .map((r) => `${r.method} ${r.path.replace(/\{[^}]*\}/g, "")}`);
  return [...new Set(routes)].sort();
}

// A route's entry in the page is a heading of the form: ### `GET /api/health`
const documented = [...page.matchAll(/^#{2,6} `([A-Z]+) (\/api\/[^`\s]*)`/gm)].map((m) => `${m[1]} ${m[2]}`);

describe("docs/api.md", () => {
  it("has an entry for every route the daemon registers", () => {
    expect(registered().filter((r) => !documented.includes(r))).toEqual([]);
  });

  it("lists no route the daemon does not register", () => {
    const real = registered();
    expect(documented.filter((r) => !real.includes(r))).toEqual([]);
  });

  it("lists each route once", () => {
    expect(documented.filter((r, i) => documented.indexOf(r) !== i)).toEqual([]);
  });
});
