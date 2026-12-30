#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const { addMessage, addProject, addRepo, createThread, holdHarness, layout, loadBootstrap, openStore } = await import(
  pathToFileURL(resolve("packages/core/dist/index.js"))
);

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const evidence = process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "lost-connection-evidence-"));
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

const home = mkdtempSync(join(tmpdir(), "yagura-lost-connection-"));
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("YAGURA_")) delete env[key];
const port = await freePort();
Object.assign(env, { YAGURA_HOME: home, YAGURA_BIND: "127.0.0.1", YAGURA_PORT: String(port), YAGURA_SKILLS_DIR: join(home, "skills") });

const db = openStore(layout(loadBootstrap(env)).db);
// No agent may start: the drive only reads.
holdHarness(db, "claude", new Date(Date.now() + 3_600_000).toISOString(), "Offline lost connection proof");
addRepo(db, { id: "local", url: join(home, "origin.git"), defaultBranch: "main" });
addProject(db, { id: "alpha", name: "alpha", goal: "Stand", predicate: "Standing", repos: ["local"] });
const thread = createThread(db, { title: "Lost connection" });
addMessage(db, { threadId: thread.id, role: "system", body: "message before" });

// Between the browser and the daemon. "cut" ends an API reply halfway through its body, "refuse" drops the request,
// "down" drops the live stream too,
// "poll" drops only the spend's 30 second poll.
let mode = "pass";
const streams = new Set();
const cuts = { cut: 0, refuse: 0, down: 0, poll: 0 };
const proxy = createHttpServer((req, res) => {
  const stream = req.url.startsWith("/api/stream");
  const api = req.url.startsWith("/api/");
  const now = mode;
  if (api && (now === "down" || (now === "refuse" && !stream) || (now === "poll" && req.url === "/api/cost"))) {
    cuts[now]++;
    return req.socket.destroy();
  }
  const up = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, (from) => {
    if (stream) {
      streams.add(res);
      res.on("close", () => (streams.delete(res), up.destroy()));
      res.writeHead(from.statusCode, from.headers);
      res.flushHeaders();
      return from.pipe(res);
    }
    const chunks = [];
    from.on("data", (c) => chunks.push(c));
    from.on("end", () => {
      const body = Buffer.concat(chunks);
      const headers = { ...from.headers, "content-length": String(body.length), "cache-control": "no-store" };
      delete headers["transfer-encoding"];
      res.writeHead(from.statusCode, headers);
      if (!api || now !== "cut") return res.end(body);
      cuts.cut++;
      res.write(body.subarray(0, Math.floor(body.length / 2)), () => setTimeout(() => res.socket?.destroy(), 20));
    });
  });
  up.on("error", () => res.destroy());
  req.pipe(up);
});

const log = openSync(join(evidence, "lost-connection-daemon.log"), "w");
const daemon = spawn(process.execPath, ["apps/cli/dist/main.js", "daemon"], { env, stdio: ["ignore", log, log] });
closeSync(log);
const proxyPort = await freePort();
await once(proxy.listen(proxyPort, "127.0.0.1"), "listening");
const origin = `http://127.0.0.1:${proxyPort}`;
const cdpPort = await freePort();
const profile = mkdtempSync(join(tmpdir(), "lost-connection-chrome-"));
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
  const thrown = [];
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.method === "Runtime.exceptionThrown") {
      const e = msg.params.exceptionDetails;
      thrown.push((e.exception?.description ?? e.text).split("\n")[0]);
    }
    waits.get(msg.id)?.(msg);
  });
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waits.set(++id, (msg) => (msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : done(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem("yagura.tour", "1"); } catch {}` });
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });

  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(evidence, `${name}.png`), Buffer.from(data, "base64"));
  };
  const has = (text) => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
  const up = async (text) => ({ header: await evaluate(`!!document.querySelector("header.hdr")`), content: await has(text) });
  const appears = (text) =>
    until(text, () => has(text)).then(
      () => true,
      () => false,
    );
  // The narrow header keeps the daemon's state in its menu.
  const headerSays = async () => {
    await evaluate(`document.querySelector('.hdr-burger[aria-controls="main-menu"]').click()`);
    await delay(400);
    const text = await evaluate(`document.querySelector(".hdr-host")?.textContent`);
    await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await delay(400);
    return text;
  };

  const PAGES = [
    {
      name: "talk",
      path: `/talk/${thread.id}`,
      shows: (n) => `message ${n}`,
      change: (n) => addMessage(db, { threadId: thread.id, role: "system", body: `message ${n}` }),
    },
    { name: "projects", path: "/projects", shows: (n) => `goal ${n}`, change: (n) => rename(n) },
    { name: "project", path: "/p/alpha", shows: (n) => `goal ${n}`, change: (n) => rename(n) },
  ];
  // The thread event is what tells an open page to read again.
  function rename(n) {
    db.prepare("UPDATE projects SET goal = ? WHERE id = 'alpha'").run(`goal ${n}`);
    addMessage(db, { threadId: thread.id, role: "system", body: `changed ${n}` });
  }

  for (const page of PAGES) {
    for (const lost of ["cut", "refuse", "down"]) {
      const label = `${page.name}, ${lost}`;
      const before = `${lost} before`;
      const after = `${lost} after`;
      mode = "pass";
      page.change(before);
      thrown.length = 0;
      await send("Page.navigate", { url: "about:blank" });
      await send("Page.navigate", { url: origin + page.path });
      check(`${label}: loads`, await appears(page.shows(before)), true);
      await delay(1000);
      const seen = cuts[lost];
      mode = lost;
      if (lost === "down") {
        for (const s of streams) s.destroy();
        await delay(1000);
        // Written while the stream is down, so the page never gets its event.
        page.change(after);
      } else {
        page.change(after);
        await until(`a ${lost} reply`, async () => cuts[lost] > seen);
        await delay(1000);
      }
      await shot(`${page.name}-${lost}-while-lost`);
      check(`${label}: header and earlier content stay while the connection is lost`, await up(page.shows(before)), { header: true, content: true });
      check(`${label}: no 'Failed to fetch' in place of the page`, await has("Failed to fetch"), false);
      check(`${label}: the header reports it`, await headerSays(), "daemon unreachable");
      mode = "pass";
      check(`${label}: catches up without a reload`, await appears(page.shows(after)), true);
      await delay(3500);
      await shot(`${page.name}-${lost}-recovered`);
      check(`${label}: the header is back to normal`, await headerSays(), `127.0.0.1:${proxyPort}`);
      check(`${label}: no uncaught page error`, thrown, []);
    }
  }

  // A wide screen shows the header's state without opening a menu, which would itself start a read. No event is written here.
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const host = () => evaluate(`document.querySelector("header .hdr-host")?.textContent`);
  const says = (text, seconds) =>
    (async () => {
      for (let i = 0; i < seconds * 10 && (await host()) !== text; i++) await delay(100);
      return host();
    })();
  for (const [lost, seconds] of [
    ["down", 5],
    ["poll", 40],
  ]) {
    const label = `wide, ${lost}`;
    mode = "pass";
    thrown.length = 0;
    await send("Page.navigate", { url: "about:blank" });
    await send("Page.navigate", { url: `${origin}/projects` });
    check(`${label}: loads`, await appears("goal down after"), true);
    check(`${label}: starts with the host`, await says(`127.0.0.1:${proxyPort}`, 5), `127.0.0.1:${proxyPort}`);
    await delay(1000);
    mode = lost;
    if (lost === "down") for (const s of streams) s.destroy();
    check(`${label}: the header reports it with no event`, await says("daemon unreachable", seconds), "daemon unreachable");
    check(`${label}: earlier content stays`, await up("goal down after"), { header: true, content: true });
    await shot(`wide-${lost}-while-lost`);
    mode = "pass";
    check(`${label}: the header is back to normal`, await says(`127.0.0.1:${proxyPort}`, 10), `127.0.0.1:${proxyPort}`);
    check(`${label}: no uncaught page error`, thrown, []);
  }

  mode = "pass";
  await send("Page.navigate", { url: "about:blank" });
  mode = "refuse";
  await send("Page.navigate", { url: `${origin}/projects` });
  check("first load, lost: shows an error", await appears("Failed to fetch"), true);
  mode = "pass";
  check("first load: loads by itself once reachable", await appears("goal down after"), true);
  check("first load: the error is gone", await has("Failed to fetch"), false);
  ws.close();
} finally {
  chrome.kill();
  daemon.kill("SIGTERM");
  await once(daemon, "exit");
  proxy.closeAllConnections();
  proxy.close();
  db.close();
  await delay(300);
  for (const dir of [home, profile]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures.length ? `${failures.length} checks failed` : "all checks passed");
process.exit(failures.length ? 1 : 0);
