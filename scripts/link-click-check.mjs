// Real clicks on every row, tower and navigating button, in headless Chrome served by a daemon on a throwaway home (exit 1 on any failure): middle and Cmd-click must open a new tab and leave this one, a plain click must navigate this one. Build first: pnpm -r build.
//   node scripts/link-click-check.mjs [screenshot dir]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.argv[2] ?? process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "tower-shots-"));
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const port = await freePort();
for (const key of Object.keys(process.env)) if (key.startsWith("YAGURA_")) delete process.env[key];
const env = { ...process.env, YAGURA_HOME: mkdtempSync(join(tmpdir(), "tower-home-")), YAGURA_PORT: String(port) };
const daemon = spawn(process.execPath, [join(root, "apps/cli/dist/main.js"), "daemon"], { stdio: "ignore", env });
const debugPort = await freePort();
const chrome = spawn(
  CHROME,
  ["--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "cdp-"))}`, "--no-first-run", "about:blank"],
  { stdio: "ignore" },
);
process.on("exit", () => {
  daemon.kill();
  chrome.kill();
});
const origin = `http://127.0.0.1:${port}`;
const until = async (what, probe) => {
  for (let i = 0; i < 100; i++) {
    const value = await probe().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
};
await until("the daemon", async () => (await fetch(`${origin}/api/projects`)).ok);
const target = await until("Chrome", async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((t) => t.type === "page"));

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const waits = new Map();
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(m.data);
  waits.get(msg.id)?.(msg);
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    waits.set(++id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};

const project = (name) => ({
  project: {
    id: name,
    state: "active",
    goal: "A goal",
    after: [],
    mergePolicy: "manual",
    andonReason: null,
    createdAt: `2026-01-01T00:00:0${name.length}Z`,
    closedAt: null,
  },
  workCounts: {},
  running: 1,
  planning: false,
  maxInFlight: 3,
  openGates: 0,
  blocked: 0,
  lastLanded: null,
  summary: null,
  costUsd: 0,
  budgetUsd: null,
});
const unit = { id: 1, seq: 3, type: "work", title: "A unit", goal: "g", projectId: "alpha", state: "building" };
const gate = {
  id: 1,
  kind: "question",
  question: "Which one?",
  options: ["a", "b"],
  state: "answered",
  answer: "a",
  defaultOption: null,
  resolvedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  projectId: "alpha",
  unit: { seq: 3, title: "A unit" },
};
const report = {
  id: 2,
  kind: "report",
  question: "Done, see thread 12",
  options: ["ok"],
  state: "open",
  answer: null,
  defaultOption: null,
  createdAt: "2026-01-01T00:00:00Z",
  projectId: "alpha",
};
const mocks = {
  "/api/projects": [project("alpha"), project("beta")],
  "/api/agents": {
    attempts: [
      {
        id: 7,
        state: "handed_off",
        handoffStatus: "done",
        failureMode: null,
        missingSkills: [],
        harness: "claude",
        n: 1,
        role: "worker",
        agentNo: 1,
        model: "claude-sonnet-5-5",
        costUsd: 1,
        contextPeak: 100,
        startedAt: "2026-01-01T00:00:00Z",
        endedAt: "2026-01-01T00:05:00Z",
        unit,
      },
    ],
    watchman: [
      {
        id: 1,
        costUsd: 0.1,
        threadId: 5,
        threadTitle: "A thread",
        state: "done",
        model: "claude-sonnet-5-5",
        contextPeak: 10,
        startedAt: "2026-01-01T00:00:00Z",
        endedAt: "2026-01-01T00:01:00Z",
      },
    ],
    caps: { maxParallelAgents: 4, running: 0 },
  },
  "/api/inbox": {
    waiting: [
      { kind: "proposal", id: "prop4", projectId: "alpha", proposalId: 4, threadId: 9, threadTitle: "t", summary: "A proposal", at: "2026-01-01T00:00:00Z" },
      { kind: "gate", id: "gate2", projectId: "alpha", unit: null, gate: report },
    ],
    resolved: [gate],
  },
  "/api/threads": [],
  "/api/environments": [],
};
await send("Page.enable");
await send("Runtime.enable");
let injected;
const visit = async (path, width, ready) => {
  if (injected) await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injected });
  await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  ({ identifier: injected } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("yagura.tour", "1");
      const mocks = ${JSON.stringify(mocks)};
      const real = window.fetch;
      window.fetch = (input, init) => { const k = String(input).split("?")[0]; return k in mocks ? Promise.resolve(new Response(JSON.stringify(mocks[k]), { headers: { "content-type": "application/json" } })) : real(input, init); };
      addEventListener("DOMContentLoaded", () => document.head.insertAdjacentHTML("beforeend", "<style>*{animation:none!important}</style>"));`,
  }));
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: `${origin}${path}` });
  await until(`${path} to render`, () => evaluate(ready)).catch(async (e) => {
    throw new Error(`${e.message}: ${await evaluate("document.body.innerText.slice(0, 300)")}`);
  });
  await sleep(300);
};
const centre = async (selector, text) => {
  const p = await evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => !${JSON.stringify(text ?? "")} || e.textContent.includes(${JSON.stringify(text ?? "")}));
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);
  if (!p) throw new Error(`no ${selector} ${text ?? ""}`);
  return p;
};
const tabs = async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).filter((t) => t.type === "page");
const mouse = async (x, y, button, modifiers) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: button === "middle" ? 4 : 1, clickCount: 1, modifiers });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1, modifiers });
};
const problems = [];
let checked = 0;
const closeExtras = async () => {
  for (const t of await tabs()) if (t.id !== target.id) await fetch(`http://127.0.0.1:${debugPort}/json/close/${t.id}`);
};

// Each case clicks the point where `selector` (or the cell named by `cell`) is, and expects `to`.
async function check(name, path, width, ready, pick, to) {
  await visit(path, width, ready);
  for (const [how, button, modifiers] of [
    ["middle-click", "middle", 0],
    ["Cmd-click", "left", 4],
  ]) {
    await closeExtras();
    const [x, y] = await centre(...pick);
    await mouse(x, y, button, modifiers);
    await sleep(700);
    const now = await tabs();
    const here = await evaluate(`location.pathname + location.search`);
    const opened = now.filter((t) => t.id !== target.id).map((t) => t.url.replace(origin, ""));
    checked++;
    if (here !== path || opened.length !== 1 || opened[0] !== to)
      problems.push(`${name} (${width}px) ${how}: this tab at ${here}, new tabs ${JSON.stringify(opened)}, wanted one at ${to}`);
  }
  await closeExtras();
  const [x, y] = await centre(...pick);
  await mouse(x, y, "left", 0);
  await sleep(500);
  const after = await evaluate(`location.pathname + location.search`);
  const reloaded = await evaluate(`performance.getEntriesByType("navigation").length === 1 && !!window.__stay`).catch(() => false);
  checked++;
  if (after !== to) problems.push(`${name} (${width}px) plain click: went to ${after}, wanted ${to}`);
  void reloaded;
}

const rowCell = (n) => ["tr.tbl-row td:nth-child(" + n + ")"];
const grid = (rows) => `document.querySelectorAll("tr.tbl-row").length >= ${rows} && document.fonts.status === "loaded"`;
for (const width of [1440, 390]) {
  const cell = (n) => (width === 390 ? ["tr.tbl-row td:nth-child(" + n + ")"] : ["tr.tbl-row td:nth-child(" + n + ")"]);
  await check("Projects row", "/projects", width, grid(2), cell(2), "/p/beta");
  await check("Agents row", "/agents", width, grid(2), ["tr.tbl-row td:nth-child(2)", "A unit"], "/a/7");
  await check("Agents watchman row", "/agents", width, grid(2), ["tr.tbl-row td:nth-child(2)", "A thread"], "/talk/5");
  await check("Gates resolved row", "/gates", width, grid(1), cell(2), "/p/alpha/u/3");
  await check("Gates Open button", "/gates", width, grid(1), ["a.btn", "Open"], "/talk/9");
  await check("Gates Read button", "/gates", width, grid(1), ["a.btn", "Read"], "/talk/12");
}
await check("home tower", "/", 1440, `document.querySelectorAll("svg a").length === 2 && document.fonts.status === "loaded"`, ["svg a"], "/p/beta");
await check("Talk New conversation", "/talk/5", 1440, `!!document.querySelector("a.btn.lamp")`, ["a.btn.lamp", "New conversation"], "/talk");

for (const p of problems) console.error(p);
console.log(`${checked} checks, ${problems.length} failures`);
process.exit(problems.length ? 1 : 0);
