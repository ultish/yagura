#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const { addGate, addProject, addRepo, holdHarness, layout, loadBootstrap, openStore } = await import(pathToFileURL(resolve("packages/core/dist/index.js")));

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const evidence = process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "home-watch-strip-evidence-"));
mkdirSync(evidence, { recursive: true });

const failures = [];
function check(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected);
    console.log(`PASS ${label}`);
  } catch (error) {
    failures.push(label);
    console.error(`FAIL ${label}\n${error.message}`);
  }
}

async function freePort() {
  const listener = createServer();
  await once(listener.listen(0, "127.0.0.1"), "listening");
  const { port } = listener.address();
  await new Promise((done) => listener.close(done));
  assert.notEqual(port, 7300);
  return port;
}

async function until(label, read) {
  for (let i = 0; i < 100; i++) {
    const value = await read().catch(() => null);
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const home = mkdtempSync(join(tmpdir(), "yagura-watch-strip-"));
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("YAGURA_")) delete env[key];
const port = await freePort();
Object.assign(env, { YAGURA_HOME: home, YAGURA_BIND: "127.0.0.1", YAGURA_PORT: String(port), YAGURA_SKILLS_DIR: join(home, "skills") });
const origin = `http://127.0.0.1:${port}`;

const db = openStore(layout(loadBootstrap(env)).db);
// No agent may start: the projects exist only to stand as towers.
holdHarness(db, "claude", new Date(Date.now() + 3_600_000).toISOString(), "Offline watch strip proof");
addRepo(db, { id: "local", url: join(home, "origin.git"), defaultBranch: "main" });
for (const name of ["alpha", "beta", "gamma"]) addProject(db, { id: name, name, goal: "Stand", predicate: "Standing", repos: ["local"] });
// Enough below the towers that the page can scroll them off the top.
for (let i = 1; i <= 16; i++) {
  addProject(db, { id: `old-${i}`, name: `old-${i}`, goal: "Rest", predicate: "Rested", repos: ["local"] });
  db.prepare("UPDATE projects SET state = 'closed' WHERE id = ?").run(`old-${i}`);
}

const log = openSync(join(evidence, "watch-strip-daemon.log"), "w");
const daemon = spawn(process.execPath, ["apps/cli/dist/main.js", "daemon"], { env, stdio: ["ignore", log, log] });
closeSync(log);
const cdpPort = await freePort();
const profile = mkdtempSync(join(tmpdir(), "watch-strip-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], {
  stdio: "ignore",
});

try {
  await until("the daemon", () => fetch(`${origin}/api/health`).then((r) => r.ok));
  const target = await until("Chrome", () =>
    fetch(`http://127.0.0.1:${cdpPort}/json`)
      .then((r) => r.json())
      .then((ts) => ts.find((t) => t.type === "page")),
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  let id = 0;
  const waits = new Map();
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    waits.get(msg.id)?.(msg);
  });
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waits.set(++id, (msg) => (msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : done(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("yagura.tour", "1");
      localStorage.setItem("yagura.disclosure.home.projects.closed", "open");
      addEventListener("DOMContentLoaded", () => {
        const s = document.createElement("style");
        s.textContent = "* { overflow-anchor: none !important }";
        document.head.append(s);
      });`,
  });

  const STRIP = `[aria-label="Collapsed watch: projects and their lights"]`;
  const settle = () => evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50))))`);
  const scrollTo = async (y) => {
    await evaluate(`window.scrollTo(0, ${y})`);
    await settle();
  };
  const state = () =>
    evaluate(`(() => {
      const box = (s) => document.querySelector(s)?.getBoundingClientRect();
      const nav = box(".hdr");
      const scene = document.querySelector("main.home svg").closest("main.home > div").getBoundingClientRect();
      const strip = box('${STRIP}');
      return {
        y: scrollY,
        navBottom: Math.round(nav.bottom),
        sceneTop: Math.round(scene.top),
        sceneBottom: Math.round(scene.bottom),
        sceneDocTop: Math.round(scene.top + scrollY),
        legendDocTop: Math.round(box("main.home .legend").top + scrollY),
        stripTop: strip ? Math.round(strip.top) : null,
        innerHeight,
      };
    })()`);

  const open = async (width, height, mobile, bellRows) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await send("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: 1 });
    await send("Page.navigate", { url: "about:blank" });
    await send("Page.navigate", { url: `${origin}/` });
    await until("the home page", () =>
      evaluate(
        `!!document.querySelector("main.home svg") && !!document.querySelector("main.home .legend") && document.querySelectorAll('section[aria-labelledby="bell"] > .item').length === ${bellRows}`,
      ),
    );
    await delay(500);
    assert.equal(await evaluate(`getComputedStyle(document.body).overflowAnchor`), "none");
  };

  // Scrolls 4px at a time past the strip's trigger and back: the page must move only by the scroll, and the strip change once each way.
  const slowScroll = async (label) => {
    const start = await state();
    const end = start.sceneDocTop + (start.sceneBottom - start.sceneTop) + 80;
    for (const [direction, from, to, step] of [
      ["down", 0, end, 4],
      ["up", end, 0, -4],
    ]) {
      await scrollTo(from);
      await evaluate(`(() => {
        window.__strip = [];
        let shown = !!document.querySelector('${STRIP}');
        window.__watch?.disconnect();
        window.__watch = new MutationObserver(() => {
          const now = !!document.querySelector('${STRIP}');
          if (now !== shown) window.__strip.push((shown = now));
        });
        window.__watch.observe(document.querySelector("main.home"), { childList: true, subtree: true });
      })()`);
      const samples = [await state()];
      for (let y = from + step; step > 0 ? y <= to : y >= to; y += step) {
        await scrollTo(y);
        samples.push(await state());
      }
      const jumps = [];
      for (let i = 1; i < samples.length; i++) {
        const shift = samples[i].legendDocTop - samples[i - 1].legendDocTop;
        if (shift) jumps.push({ y: samples[i].y, shift });
      }
      writeFileSync(join(evidence, `${label}-${direction}.json`), JSON.stringify(samples) + "\n");
      console.log(`${label} ${direction}: ${samples.length} samples, ${jumps.length} shifts ${JSON.stringify(jumps.slice(0, 10))}`);
      check(`${label} ${direction}: content moves only by the scrolled distance`, jumps.length, 0);
      check(`${label} ${direction}: the strip changes once`, await evaluate("window.__strip"), [direction === "down"]);
    }
  };

  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, "base64"));
  };

  await open(390, 844, true, 0);
  await slowScroll("phone, empty bell");

  for (let i = 1; i <= 8; i++) {
    addGate(db, { projectId: "alpha", kind: "report", question: `Long bell question ${i}: which way should this go?`, options: ["seen"] });
  }
  await open(390, 844, true, 8);
  const top = await state();
  await shot("phone-long-bell-top");
  check("long bell: the towers start below the first screen", top.sceneTop >= top.innerHeight, true);
  check("long bell: no strip at scroll position 0", [top.y, top.stripTop], [0, null]);
  check(
    "long bell: the bell heading is fully visible",
    await evaluate(`(() => {
      const h = document.getElementById("bell");
      const r = h.getBoundingClientRect();
      const nav = document.querySelector(".hdr").getBoundingClientRect();
      return r.top >= nav.bottom && r.bottom <= innerHeight && [r.top + 1, r.bottom - 1].every((y) => h.contains(document.elementFromPoint(r.left + 2, y)));
    })()`),
    true,
  );
  await scrollTo(1e6);
  const bottom = await state();
  await shot("phone-long-bell-bottom");
  check("long bell, jump to the bottom: the towers are above the nav", bottom.sceneBottom <= bottom.navBottom, true);
  check("long bell, jump to the bottom: the strip is under the nav", bottom.stripTop, bottom.navBottom);
  await scrollTo(0);
  check("long bell, back at the top: no strip", (await state()).stripTop, null);
  await slowScroll("phone, long bell");

  await open(1280, 800, false, 8);
  check("desktop, at the top: no strip", (await state()).stripTop, null);
  await scrollTo(1e6);
  const desktop = await state();
  await shot("desktop-bottom");
  check("desktop, scrolled: the towers are above the nav", desktop.sceneBottom <= desktop.navBottom, true);
  check("desktop, scrolled: the strip is under the nav", desktop.stripTop, desktop.navBottom);
  const link = await evaluate(`(() => {
    const a = document.querySelector('${STRIP} a[href="/p/beta"]');
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  check("desktop: the strip links the project", link !== null, true);
  if (link) {
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...link, button: "left", clickCount: 1 });
    await settle();
    check("desktop: clicking the strip's link opens the project", await evaluate("location.pathname"), "/p/beta");
  }
  ws.close();
} finally {
  chrome.kill();
  daemon.kill("SIGTERM");
  await once(daemon, "exit");
  db.close();
  await delay(300);
  for (const dir of [home, profile]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures.length ? `${failures.length} checks failed` : "all checks passed");
process.exit(failures.length ? 1 : 0);
