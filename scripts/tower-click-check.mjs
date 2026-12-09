// Real mouse clicks on the home page's towers in headless Chrome, served by a daemon on a throwaway home (exit 1 on any failure). Build first: pnpm -r build.
//   node scripts/tower-click-check.mjs [screenshot dir]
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

const project = (name, over = {}, state = "running") => ({
  project: { id: name, state, after: [], andonReason: null, createdAt: `2026-01-01T00:00:${name.slice(-2)}Z`, closedAt: null },
  workCounts: {},
  running: 0,
  planning: false,
  maxInFlight: 6,
  openGates: 0,
  blocked: 0,
  lastLanded: null,
  summary: null,
  costUsd: 0,
  budgetUsd: null,
  ...over,
});
const names = (n) => Array.from({ length: n }, (_, i) => `p${String(i).padStart(2, "0")}`);
const scenes = {
  // Lit, planning, ringing, idle and dark towers side by side.
  mixed: names(6).map(
    (name, i) =>
      [
        project(name, { running: 6 }),
        project(name, { planning: true }),
        project(name, { openGates: 2 }),
        project(name),
        project(name, {}, "framing"),
        project(name, { running: 1, maxInFlight: 2 }),
      ][i],
  ),
  // Urgent projects are never folded away, so the scene can be packed past six.
  crowded: names(10).map((name) => project(name, { running: 6, planning: true })),
  packed: names(24).map((name) => project(name, { running: 6 })),
};

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

let injected;
const open = async (projects) => {
  if (injected) await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injected });
  ({ identifier: injected } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("yagura.tour", "1");
      const real = window.fetch;
      window.fetch = (input, init) => String(input).split("?")[0] === "/api/projects"
        ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify(projects))}, { headers: { "content-type": "application/json" } }))
        : real(input, init);
      addEventListener("DOMContentLoaded", () => document.head.insertAdjacentHTML("beforeend", "<style>*{animation:none!important}</style>"));`,
  }));
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: `${origin}/` });
  await until("the towers", () => evaluate(`document.querySelectorAll("g[role=link]").length === ${projects.length} && document.fonts.status === "loaded"`));
  await sleep(500);
};
const goHome = async (count) => {
  await evaluate(`history.back()`);
  await until("home again", () => evaluate(`location.pathname === "/" && document.querySelectorAll("g[role=link]").length === ${count}`));
};

// Points in tower units (the drawing's own coordinates) where nothing is painted.
const gaps = {
  "between left leg and ladder": [-20, -50],
  "between right leg and ladder": [20, -50],
  "between rungs and braces": [18, -93],
  "beside the left window posts": [-40, -205],
  "beside the right window posts": [40, -205],
  "above the left roof slope": [-36, -246],
  "above the right roof slope": [36, -246],
};
// Points in scene units below the tower's base, clear of both text lines.
const below = { "between the base and the name": [-30, 3] };

const points = (gapList, belowList) => `(() => [...document.querySelectorAll("g[role=link]")].map((link) => {
  const tower = link.querySelector("g[transform]");
  const [, tx, ty, s] = tower.getAttribute("transform").match(/translate\\(([\\d.-]+) ([\\d.-]+)\\) scale\\(([\\d.]+)\\)/).map(Number);
  const svg = link.ownerSVGElement;
  const screen = (x, y) => { const p = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM()); return [p.x, p.y]; };
  const spacing = 1440 / document.querySelectorAll("g[role=link]").length;
  const all = [
    ...Object.entries(${JSON.stringify(gapList)}).map(([where, [x, y]]) => [where, x * s, y * s]),
    ...Object.entries(${JSON.stringify(belowList)}).map(([where, [x, y]]) => [where, x * s, y]),
  ].filter(([, dx]) => Math.abs(dx) < spacing / 2 - 1);
  return { name: link.getAttribute("aria-label").split(":")[0], points: all.map(([where, dx, dy]) => [where, ...screen(tx + dx, ty + dy)]) };
}))()`;

const at = (x, y) => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  return { hit: el?.closest("g[role=link]")?.getAttribute("aria-label").split(":")[0] ?? null, cursor: el && getComputedStyle(el).cursor };
})()`;

// Every screen pixel (step 3) that opens a tower must lie in that tower's own footprint or on its own text.
const strays = `(() => {
  const links = [...document.querySelectorAll("g[role=link]")];
  const svg = links[0].ownerSVGElement;
  const box = svg.getBoundingClientRect();
  const inverse = svg.getScreenCTM().inverse();
  const found = {};
  for (let y = Math.max(0, box.top - 60); y < box.bottom + 20; y += 3)
    for (let x = box.left; x < box.right; x += 3) {
      const link = document.elementFromPoint(x, y)?.closest("g[role=link]");
      if (!link) continue;
      const [, tx, ty, s] = link.querySelector("g[transform]").getAttribute("transform").match(/translate\\(([\\d.-]+) ([\\d.-]+)\\) scale\\(([\\d.]+)\\)/).map(Number);
      const p = new DOMPoint(x, y).matrixTransform(inverse);
      const own = Math.abs(p.x - tx) <= 50 * s + 2 && p.y >= ty - 263 * s && p.y <= ty + 46;
      const onText = [...link.querySelectorAll("text")].some((t) => { const r = t.getBoundingClientRect(); return x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1; });
      if (!own && !onText) found[link.getAttribute("aria-label").split(":")[0]] = [Math.round(p.x - tx), Math.round(p.y - ty)];
    }
  return found;
})()`;

const problems = [];
let checked = 0;
for (const [scene, projects] of Object.entries(scenes)) {
  await open(projects);
  const clip = await evaluate(
    `(() => { const r = document.querySelector("g[role=link]").ownerSVGElement.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, scale: 1 }; })()`,
  );
  const shot = await send("Page.captureScreenshot", { format: "png", clip });
  writeFileSync(join(out, `scene-${scene}.png`), Buffer.from(shot.data, "base64"));

  const towers = await evaluate(points(gaps, below));
  for (const tower of towers)
    for (const [where, x, y] of tower.points) {
      checked++;
      const { hit, cursor } = await evaluate(at(x, y));
      if (hit !== tower.name || cursor !== "pointer") problems.push(`${scene} ${tower.name} ${where}: hit ${hit}, cursor ${cursor}`);
    }

  for (const [name, offset] of Object.entries(await evaluate(strays)))
    problems.push(`${scene} ${name}: takes clicks outside its own tower, e.g. at ${offset} from its base`);

  if (scene === "packed") continue;
  for (const tower of [towers[0], towers[towers.length - 1]])
    for (const [where, x, y] of tower.points) {
      const mouse = { x, y, button: "left", clickCount: 1 };
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
      await sleep(50);
      const path = await evaluate("location.pathname");
      checked++;
      if (path !== `/p/${tower.name}`) problems.push(`${scene} click ${where} on ${tower.name}: went to ${path}`);
      if (path !== "/") await goHome(projects.length);
    }
}

await open(scenes.mixed);
const press = async (key, code, windowsVirtualKeyCode, text) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
};
const focused = `document.activeElement?.closest("g[role=link]")?.getAttribute("aria-label").split(":")[0] ?? null`;
for (let i = 0; i < 40 && !(await evaluate(focused)); i++) await press("Tab", "Tab", 9);
await press("Tab", "Tab", 9);
const name = await evaluate(focused);
await press("Enter", "Enter", 13, "\r");
await sleep(200);
const path = await evaluate("location.pathname");
checked++;
if (!name || path !== `/p/${name}`) problems.push(`keyboard: focused ${name}, Enter went to ${path}`);

for (const p of problems) console.log(`FAIL ${p}`);
console.log(`${checked} checks, ${problems.length} failures; screenshots in ${out}`);
process.exit(problems.length ? 1 : 0);
