// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDetail } from "../api";
import { ProjectOptions } from "./ProjectOptions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let sent: unknown[] = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", async (path: string, init: { method: string; body?: string }) => {
    if (init.method !== "GET") sent.push({ path, body: JSON.parse(init.body!) });
    return new Response(JSON.stringify(init.method === "GET" ? [] : {}), { headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const project = { id: "p", mergePolicy: "human", environmentId: null, standing: true, refs: [] } as unknown as ProjectDetail["project"];
const repos = [
  { id: "api", defaultBranch: "master", target: null },
  { id: "web", defaultBranch: "main", target: "release" },
] as unknown as ProjectDetail["repos"];

const field = (repo: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Target branch in ${repo}"]`)!;
const type = (repo: string, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(repo), value);
    field(repo).dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("a project's target branches on its page", () => {
  it("shows each repo's target, with the default branch as the empty field, and saves one set and one cleared", async () => {
    await act(async () => root.render(createElement(ProjectOptions, { p: project, repos, onSaved: () => {} })));
    expect([field("api").value, field("api").placeholder, field("web").value]).toEqual(["", "master", "release"]);

    type("api", " develop ");
    type("web", "");
    await act(async () => void host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

    expect(sent).toEqual([{ path: "/api/projects/p/options", body: { targets: { api: "develop", web: null } } }]);
  });
});
