// Drives the box on a running agent's log in headless Chrome, with real key events, against a real daemon on a throwaway home with the
// fake agent as the worker (exit 1 on any failure). The agent is paused while a message waits, so its status line can be read.
// Build first: pnpm -r build.
//   node scripts/steer-box-check.mjs [screenshot dir]
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addProject, addRepo, addUnit, layout, loadBootstrap, openStore, setSetting } from "../packages/core/dist/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.argv[2] ?? process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "steer-shots-"));
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f) => {
  for (let i = 0; i < 300; i++) {
    const v = await f();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`never saw ${what}`);
};
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const port = await freePort();
for (const key of Object.keys(process.env)) if (key.startsWith("YAGURA_")) delete process.env[key];
const home = mkdtempSync(join(tmpdir(), "steer-home-"));
process.env.YAGURA_HOME = home;
process.env.YAGURA_PORT = String(port);

const source = mkdtempSync(join(tmpdir(), "steer-repo-"));
const git = (...args) => execFileSync("git", ["-C", source, "-c", "user.name=check", "-c", "user.email=check@x", ...args]);
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "start");

const pids = join(home, "fake-pids");
const fake = join(home, "fake-claude");
writeFileSync(
  fake,
  `#!/bin/sh\necho "$$ $YAGURA_ROLE" >> "${pids}"\nFAKE_MODE=engine FAKE_STEER_WAIT_MS=120000 exec "${process.execPath}" "${join(root, "packages/core/src/harness/fixtures/fake-agent.mjs")}" "$@"\n`,
);
chmodSync(fake, 0o755);

const db = openStore(layout(loadBootstrap()).db);
setSetting(db, "global", "", "harness.claude.bin", fake);
addRepo(db, { id: "shop", url: source, defaultBranch: "main" });
addProject(db, { id: "shop", name: "shop", goal: "sell things", predicate: "sold", repos: ["shop"] });
addUnit(db, {
  projectId: "shop",
  type: "work",
  repoId: "shop",
  title: "Add a retry",
  goal: "write shop",
  acceptance: ["it is written"],
  timeboxSeconds: 600,
  maxAttempts: 1,
});
db.close();

const children = [];
let agent = null;
process.on("exit", () => {
  if (agent) process.kill(agent, "SIGKILL");
  for (const c of children) c.kill();
});
const daemon = spawn(process.execPath, [join(root, "apps/cli/dist/main.js"), "daemon"], { stdio: "ignore", env: process.env });
children.push(daemon);
const origin = `http://127.0.0.1:${port}`;
const get = (path) =>
  fetch(`${origin}${path}`).then(
    (r) => (r.ok ? r.json() : null),
    () => null,
  );
await until("the daemon", () => get("/api/projects"));
agent = await until("the worker", () => {
  const line = existsSync(pids)
    ? readFileSync(pids, "utf8")
        .split("\n")
        .find((l) => l.endsWith(" worker"))
    : null;
  return line ? Number(line.split(" ")[0]) : null;
});

const attempt = await until("the worker's attempt", async () => {
  for (let n = 1; n <= 5; n++) if ((await get(`/api/attempts/${n}`))?.attempt.role === "worker") return n;
  return null;
});

const debug = await freePort();
children.push(
  spawn(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ["--headless=new", `--remote-debugging-port=${debug}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "cdp-"))}`, "--no-first-run", "about:blank"],
    { stdio: "ignore" },
  ),
);
const target = await until("Chrome", () =>
  fetch(`http://127.0.0.1:${debug}/json`)
    .then((r) => r.json())
    .then((ts) => ts.find((t) => t.type === "page"))
    .catch(() => null),
);
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const waits = new Map();
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(m.data);
  waits.get(msg.id)?.(msg);
});
const send = (method, params = {}) =>
  new Promise((r) => {
    waits.set(++id, (msg) => r(msg.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
const resize = (width, touch = false) => send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 2, mobile: touch });
const enter = async (shift = false) => {
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: shift ? 8 : 0 };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  await sleep(100);
};
const insert = async (text) => {
  await send("Input.insertText", { text });
  await sleep(100);
};
const shoot = async (name) => writeFileSync(join(out, `steer-${name}.png`), Buffer.from((await send("Page.captureScreenshot")).data, "base64"));

const box = () =>
  evaluate(`(() => {
    const el = document.querySelector("#steer");
    const r = el.getBoundingClientRect();
    const b = el.closest(".steer-box").querySelector("button");
    const br = b.getBoundingClientRect();
    return { value: el.value, height: Math.round(r.height), scrolls: el.scrollHeight > el.clientHeight, width: Math.round(r.width), disabled: b.disabled,
      buttonRight: Math.round(br.right), viewport: document.documentElement.clientWidth,
      boxRight: Math.round(el.closest(".steer-box").getBoundingClientRect().right),
      boxOverflow: el.closest(".steer-box").scrollWidth - el.closest(".steer-box").clientWidth };
  })()`);
const steers = () => get(`/api/attempts/${attempt}/steers`);

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${JSON.stringify(detail)}`);
};

await send("Page.enable");
await send("Runtime.enable");
await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("yagura.tour", "1")` });
await resize(1200);
await send("Page.navigate", { url: `${origin}/a/${attempt}` });
await until("the box", () => evaluate(`!!document.querySelector("#steer")`));
await until("the agent to wait", async () => (await evaluate(`document.body.textContent.includes("waiting to be steered")`)) === true);
process.kill(agent, "SIGSTOP");
await evaluate(`document.querySelector("#steer").focus()`);

const empty = await box();
check("starts at one line with Send off", empty.height <= 48 && empty.disabled, empty);
await enter();
await enter(true);
await enter(true);
await enter();
check("whitespace alone is not sent", (await box()).disabled && (await steers()).length === 0, await box());
await evaluate(`document.querySelector("#steer").select()`);

await insert("first line");
await enter(true);
await insert("second line");
const two = await box();
check("Shift+Enter adds a line without sending", two.value === "first line\nsecond line" && (await steers()).length === 0, two);
check("the box grows with its content", two.height > empty.height, two);
await insert("\n    pasted and indented\nlast pasted line");
const pasted = await box();
check("pasted line breaks stay", pasted.value === "first line\nsecond line\n    pasted and indented\nlast pasted line", pasted);
await insert("\nfiller".repeat(30));
const tall = await box();
check("growth stops at a cap and the box scrolls", tall.height === 220 && tall.scrolls, tall);

for (const order of ["oldest", "newest"]) {
  if (order === "newest") {
    await evaluate(`document.querySelector("button.hub-sort").click()`);
    await sleep(200);
  }
  await resize(390, true);
  await evaluate(`(() => { const el = document.querySelector("#steer"); el.focus(); el.select(); })()`);
  await insert("a long unbroken path apps/web/src/pages/a-very-long-unbroken-file-name-that-goes-on.tsx\nand a second line");
  await sleep(300);
  await evaluate(`document.querySelector(".steer-box").scrollIntoView({ block: "nearest" })`);
  const phone = await box();
  check(
    `usable at phone width, ${order} first`,
    phone.height > empty.height && phone.boxOverflow <= 0 && phone.boxRight <= phone.viewport && phone.width >= 220 && phone.buttonRight <= phone.viewport,
    phone,
  );
  await shoot(`phone-${order}`);
  await resize(1200);
}

await evaluate(`(() => { const el = document.querySelector("#steer"); el.focus(); el.select(); })()`);
const message = "first line\nsecond line\n    pasted and indented\nlast pasted line";
await insert(message);
await enter();
const after = await until("the box to empty", async () => {
  const b = await box();
  return b.value === "" ? b : null;
});
check("Enter sends and the box returns to one line", after.height === empty.height, after);
const saved = await until("the message", async () => (await steers())?.[0]);
check("the whole message is stored with its breaks", saved.body === message, saved);

// innerText is what is drawn, so a collapsed line break shows up here as a space.
const pending = await until("the pending line", () => evaluate(`document.querySelector(".steer-pending")?.innerText`));
check("the pending line shows the breaks", pending.endsWith(message), pending);
await shoot("pending");

process.kill(agent, "SIGCONT");
const said = await until("the log entry", () => evaluate(`document.querySelector(".steer-said .md")?.innerText`));
check("the agent got the breaks and the log shows them", said === message, said);
await evaluate(`document.querySelector(".steer-said").scrollIntoView({ block: "center" })`);
await shoot("said");

await send("Page.navigate", { url: `${origin}/p/shop/u/1` });
const story = await until("the unit timeline entry", () => evaluate(`document.querySelector(".story-said")?.innerText`));
check("the unit page timeline shows the breaks", story === message, story);
await shoot("unit-timeline");

console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
