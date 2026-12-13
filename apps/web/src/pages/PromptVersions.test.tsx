// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PromptVersions } from "./PromptVersions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const version = (sha: string | null, text: string | null, numbers: number[], current = false) => {
  const [units, sentBack, rounds, disagreements, reverted] = numbers;
  return { sha, text, current, units, sentBack, rounds, disagreements, reverted };
};
const history = {
  guidance: [version("g1", "Be brief.\n", [0, 0, 0, 0, 0], true)],
  notes: [
    version(null, null, [7, 3, 4, 1, 2]),
    version("n1", "Use tabs.\n", [5, 2, 3, 0, 1]),
    version("n2", "Use spaces.\n", [6, 1, 1, 0, 0]),
    version("n3", "Use spaces.\nRun the linter.\n", [0, 0, 0, 0, 0], true),
  ],
};

let host: HTMLDivElement;
let root: Root;
let asked: string[] = [];

let served: typeof history;

beforeEach(() => {
  served = history;
  asked = [];
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", async (path: string) => {
    asked.push(path);
    return new Response(JSON.stringify(served), { headers: { "content-type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = async () => {
  await act(async () => root.render(createElement(PromptVersions, { projectId: "p", role: "worker" })));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};

const notes = () => host.querySelector("section[aria-label='Note versions']")!;
const cells = () => [...notes().querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("th, td")].map((c) => c.textContent));
const diff = () => [...notes().querySelectorAll("[data-diff] > div")].map((d) => d.textContent);
const pick = (label: string, value: string) =>
  act(() => {
    const select = notes().querySelector<HTMLSelectElement>(`select[aria-label='${label}']`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("a role's prompt versions", () => {
  it("lists them in order with their numbers, runs from before versions as unknown", async () => {
    await show();
    expect(asked).toEqual(["/api/prompts/history?project=p&role=worker"]);
    expect([...notes().querySelectorAll("thead th")].map((c) => c.textContent)).toEqual([
      "Version",
      "Units",
      "Sent back",
      "Rounds of changes",
      "Disagreements",
      "Reverted or broke trunk",
    ]);
    expect(cells()).toEqual([
      ["unknown", "7", "3", "4", "1", "2"],
      ["v1 n1", "5", "2", "3", "0", "1"],
      ["v2 n2", "6", "1", "1", "0", "0"],
      ["v3 n3 current", "0", "0", "0", "0", "0"],
    ]);
  });

  it("diffs the version before the current one against it, then any two picked", async () => {
    await show();
    expect(diff()).toEqual(["+ Run the linter."]);
    pick("Compare from", "n1");
    pick("Compare to", "n2");
    expect(diff()).toEqual(["- Use tabs.", "+ Use spaces."]);
  });

  it("shows the whole text of an earlier version", async () => {
    await show();
    expect(notes().querySelector("pre")).toBeNull();
    act(() => [...notes().querySelectorAll("tbody button")][0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(notes().querySelector("pre")!.textContent).toBe("Use tabs.\n");
  });

  it("starts from the next version when the current one is the first, after going back to it", async () => {
    served = { ...history, notes: [version("n1", "Use tabs.\n", [5, 2, 3, 0, 1], true), version("n2", "Use spaces.\n", [6, 1, 1, 0, 0])] };
    await show();
    expect(diff()).toEqual(["- Use spaces.", "+ Use tabs."]);
  });
});
