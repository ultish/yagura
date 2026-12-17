import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  addEnvironment,
  addProject,
  addRepo,
  addUnit,
  createThread,
  layout,
  openStore,
  saveAction,
  type Bootstrap,
  type EnvironmentId,
  type ProjectId,
  type RepoId,
} from "@yagura/core";
import { createApp } from "./server.js";

const page = readFileSync(fileURLToPath(new URL("../../../docs/api.md", import.meta.url)), "utf8");

function daemon() {
  const boot: Bootstrap = {
    home: mkdtempSync(join(tmpdir(), "yagura-api-docs-")),
    skillsDir: "",
    bind: "127.0.0.1",
    port: 0,
    tokenFile: "",
    auth: true,
  };
  const db = openStore(layout(boot).db);
  return { db, app: createApp({ db, boot, token: null }) };
}

function registered(): string[] {
  const { app } = daemon();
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

// Entries whose body has only `?` fields, i.e. the ones the page's rule about leaving the body out is about.
const allOptional = page
  .split(/^### /m)
  .slice(1)
  .flatMap((entry) => {
    const route = entry.match(/^`([A-Z]+) (\/api\/\S+)`/);
    const fields = entry.match(/^- Body[^:]*: `\{ ([^{}]*) \}`/m)?.[1];
    return route && fields?.split(",").every((f) => f.trim().endsWith("?")) ? [{ method: route[1]!, path: route[2]! }] : [];
  });

const exceptions = page.split("\n").find((line) => line.includes("cannot be left out")) ?? "";
const named = [...exceptions.matchAll(/`([A-Z]+) (\/api\/[^`\s]*)`/g)].map((m) => `${m[1]} ${m[2]}`);

describe("docs/api.md on leaving the body out", () => {
  it("names every route with an all-optional body that refuses a request without one", async () => {
    const { db, app } = daemon();
    addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
    addEnvironment(db, { id: "e", name: "e", provider: "local-process", capacity: 1 });
    addProject(db, { id: "p" as ProjectId, name: "p", goal: "g", predicate: "done", repos: ["r" as RepoId] });
    addUnit(db, { projectId: "p" as ProjectId, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 1 });
    createThread(db, { title: "t" });
    saveAction(db, { environmentId: "e" as EnvironmentId, repoId: null, name: "test", use: "to test", command: "true" });
    const ids: Record<string, string> = { projects: "p", repos: "r", environments: "e" };
    const url = (path: string) =>
      path
        .replace(/(\w+)\/:id/, (_, kind: string) => `${kind}/${ids[kind] ?? 1}`)
        .replace(":seq", "1")
        .replace(":decision", "accept");

    const refused: string[] = [];
    for (const { method, path } of allOptional) {
      const res = await app.request(url(path), { method });
      if (res.status === 400) refused.push(`${method} ${path}`);
    }
    expect(allOptional.length).toBeGreaterThan(refused.length);
    expect(refused.sort()).toEqual([...named].sort());

    const emptyObject = async (path: string) => (await app.request(url(path), { method: "POST", body: "{}" })).status;
    expect(await emptyObject("/api/environments/:id")).toBe(200);
    expect(await emptyObject("/api/projects/:id/options")).toBe(200);
    expect(await emptyObject("/api/repos/:id/options")).toBe(200);
    expect(await emptyObject("/api/threads")).toBe(400);
    expect(await emptyObject("/api/threads/:id/messages")).toBe(400);
  });
});
