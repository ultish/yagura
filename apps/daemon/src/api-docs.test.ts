import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { XMLParser } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import { validateXML } from "xmllint-wasm";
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

const repoFileText = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");
const schema = (name: string) => repoFileText(`apps/daemon/schemas/${name}`);

async function schemaErrors(xml: string): Promise<string[]> {
  const result = await validateXML({
    xml: [{ fileName: "api.wadl", contents: xml }],
    schema: [schema("wadl.xsd").replace("http://www.w3.org/2001/xml.xsd", "xml.xsd")],
    preload: [{ fileName: "xml.xsd", contents: schema("xml.xsd") }],
  });
  return result.errors.map((e) => e.message);
}

interface WadlNode {
  id?: string;
  href?: string;
  path?: string;
  name?: string;
  style?: string;
  mediaType?: string;
  status?: string;
  param?: WadlNode[];
  representation?: WadlNode[];
  request?: WadlNode;
  response?: WadlNode[];
  method?: WadlNode[];
  resource?: WadlNode[];
}

const REPEATED = ["resource", "method", "param", "representation", "response", "doc", "option"];

// Reads the WADL the way a client would: resource paths joined onto their parents, href="#id" followed.
function wadlRoutes() {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", isArray: (name) => REPEATED.includes(name) });
  const app = parser.parse(repoFileText("docs/api.wadl")).application as WadlNode & { resources: WadlNode };
  const shared = new Map<string, WadlNode>([...(app.param ?? []), ...(app.representation ?? [])].map((n) => [`#${n.id}`, n]));
  const deref = (nodes: WadlNode[] = []): WadlNode[] => nodes.map((n) => (n.href ? shared.get(n.href)! : n));
  const routes: {
    route: string;
    templates: string[];
    query: string[];
    headers: string[];
    body: string[];
    responses: { status: string[]; types: string[] }[];
  }[] = [];
  const walk = (resource: WadlNode, parent: string, inherited: string[]) => {
    const path = `${parent}/${resource.path}`;
    const templates = [
      ...inherited,
      ...deref(resource.param)
        .filter((p) => p.style === "template")
        .map((p) => p.name as string),
    ];
    for (const method of resource.method ?? []) {
      const params = deref(method.request?.param);
      routes.push({
        route: `${method.name} ${path.replace(/\{([^}]+)\}/g, ":$1")}`,
        templates,
        query: params.filter((p) => p.style === "query").map((p) => p.name as string),
        headers: params.filter((p) => p.style === "header").map((p) => p.name as string),
        body: deref(method.request?.representation).map((r) => r.mediaType as string),
        responses: (method.response ?? []).map((r) => ({
          status: String(r.status).split(" "),
          types: deref(r.representation).map((x) => x.mediaType as string),
        })),
      });
    }
    for (const child of resource.resource ?? []) walk(child, path, templates);
  };
  for (const resource of app.resources.resource!) walk(resource, "", []);
  return routes;
}

const bodied = page
  .split(/^### /m)
  .slice(1)
  .flatMap((entry) => {
    const route = entry.match(/^`([A-Z]+ \/api\/\S+)`/);
    return route && /^- Body/m.test(entry.split(/^## /m)[0]!) ? [route[1]!] : [];
  });

describe("docs/api.wadl", () => {
  it("is well-formed and valid against the WADL schema", async () => {
    const wadl = repoFileText("docs/api.wadl");
    expect(await schemaErrors(wadl)).toEqual([]);
    expect(await schemaErrors(wadl.replace("<resources ", "<resauces "))).not.toEqual([]);
    expect(await schemaErrors(wadl.replace('style="query"', 'style="querry"'))).not.toEqual([]);
  });

  it("is still valid against the schema as the daemon serves it, with this instance's address", async () => {
    const { app } = daemon();
    const res = await app.request("/docs/api.wadl", { headers: { host: "yagura.corp.example.com:8443", "x-forwarded-proto": "https" } });
    const served = await res.text();
    expect(served).toContain('<resources base="https://yagura.corp.example.com:8443/">');
    expect(await schemaErrors(served)).toEqual([]);
  });

  it("has every route the daemon registers", () => {
    const listed = wadlRoutes().map((r) => r.route);
    expect(registered().filter((r) => !listed.includes(r))).toEqual([]);
  });

  it("lists no route the daemon does not register, and each once", () => {
    const real = registered();
    const listed = wadlRoutes().map((r) => r.route);
    expect(listed.filter((r) => !real.includes(r))).toEqual([]);
    expect(listed.filter((r, i) => listed.indexOf(r) !== i)).toEqual([]);
  });

  it("declares each route's path parameters", () => {
    for (const { route, templates } of wadlRoutes()) expect([route, templates]).toEqual([route, [...route.matchAll(/:(\w+)/g)].map((m) => m[1])]);
  });

  it("gives a JSON request body to the routes the reference page gives one", () => {
    const withBody = wadlRoutes().filter((r) => r.body.length);
    expect(withBody.map((r) => r.route).sort()).toEqual([...bodied].sort());
    expect([...new Set(withBody.flatMap((r) => r.body))]).toEqual(["application/json"]);
  });

  it("describes the token and the error response on every route", () => {
    for (const r of wadlRoutes()) {
      expect([r.route, r.headers.includes("Authorization"), r.query.includes("token")]).toEqual([r.route, true, true]);
      const unauthorized = r.responses.find((x) => x.status.includes("401"));
      expect([r.route, unauthorized?.types]).toEqual([r.route, ["application/json"]]);
    }
  });

  it("marks the streaming routes, and only those, as server-sent events", () => {
    const routes = wadlRoutes();
    const streams = routes.filter((r) => r.responses.some((x) => x.types.includes("text/event-stream")));
    expect(streams.map((r) => [r.route, r.query.filter((q) => q !== "token"), r.headers.filter((h) => h !== "Authorization")])).toEqual(
      expect.arrayContaining([
        ["GET /api/stream", ["since", "project"], ["Last-Event-ID"]],
        ["GET /api/attempts/:id/stream", ["from"], []],
        ["GET /api/doctor-runs/:id/stream", ["from"], []],
      ]),
    );
    expect(streams).toHaveLength(3);
  });

  it("is linked from the reference page", () => {
    expect(page).toContain("](api.wadl)");
  });
});
