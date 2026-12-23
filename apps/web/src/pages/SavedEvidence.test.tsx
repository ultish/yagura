// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SavedEvidence } from "./Settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let calls: string[];

beforeEach(async () => {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const cleaned = calls.some((c) => c.startsWith("POST"));
    const body =
      init?.method === "POST"
        ? { files: 3, bytes: 2 * 1024 ** 3 }
        : { bytes: 3 * 1024 ** 3, finished: cleaned ? { bytes: 0, files: 0, units: 0 } : { bytes: 2 * 1024 ** 3, files: 3, units: 1 } };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<SavedEvidence />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const press = (label: string) => act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());

it("says what a clean-up would delete, and deletes nothing until it is confirmed", async () => {
  expect(host.textContent).toContain("3.0 GB in all. 2.0 GB of it is screenshots and files from 1 finished unit.");
  await press("Clean up…");
  expect(host.textContent).toContain("Delete 3 files from 1 finished unit");
  await press("Keep them");
  expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  await press("Clean up…");
  await press("Delete them");
  expect(calls).toContain("POST /api/evidence/clean-up");
  expect(host.textContent).toContain("Deleted 3 files, 2.0 GB freed.");
  expect(host.textContent).toContain("Finished units have no files to clean up.");
});
