// Drives the unit and project pages' "Ask the watch" panel in headless Chrome against a real daemon on a throwaway home with the fake agent as the
// watchman (exit 1 on any failure). Build first: pnpm -r build.
//   node scripts/ask-watch-check.mjs [screenshot dir]
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addProject, addRepo, addUnit, layout, loadBootstrap, openStore, setProjectState, setSetting } from "../packages/core/dist/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.argv[2] ?? process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "ask-shots-"));
mkdirSync(out, { recursive: true });

const port = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
for (const key of Object.keys(process.env)) if (key.startsWith("YAGURA_")) delete process.env[key];
process.env.YAGURA_HOME = mkdtempSync(join(tmpdir(), "ask-home-"));
process.env.YAGURA_PORT = String(port);

const fake = join(process.env.YAGURA_HOME, "fake-claude");
writeFileSync(
  fake,
  `#!/bin/sh\nFAKE_MODE=engine FAKE_DELAY_MS=700 exec "${process.execPath}" "${join(root, "packages/core/src/harness/fixtures/fake-agent.mjs")}" "$@"\n`,
);
chmodSync(fake, 0o755);

const db = openStore(layout(loadBootstrap()).db);
setSetting(db, "global", "", "harness.claude.bin", fake);
addRepo(db, { id: "shop", url: process.env.YAGURA_HOME, defaultBranch: "main" });
addProject(db, { id: "shop", name: "shop", goal: "sell things", predicate: "sold", repos: ["shop"] });
setProjectState(db, "shop", "paused");
const acceptance = Array.from({ length: 30 }, (_, i) => `Outcome number ${i + 1} holds for apps/web/src/pages/a-very-long-unbroken-file-name.tsx`);
addUnit(db, {
  projectId: "shop",
  type: "work",
  repoId: "shop",
  title: "Add a retry",
  goal: "Retry failed payments",
  acceptance,
  timeboxSeconds: 600,
  maxAttempts: 1,
});
db.close();

const daemon = spawn(process.execPath, [join(root, "apps/cli/dist/main.js"), "daemon"], { stdio: "ignore", env: process.env });
process.on("exit", () => daemon.kill());
const origin = `http://127.0.0.1:${port}`;
let up = false;
for (let i = 0; i < 100 && !up; i++) {
  await new Promise((r) => setTimeout(r, 100));
  up = await fetch(`${origin}/api/projects`).then(
    (r) => r.ok,
    () => false,
  );
}
if (!up) throw new Error("the daemon did not come up");

const helpers = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (what, f) => { for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await sleep(50); } throw new Error("never saw " + what); };
  const panel = () => document.querySelector("dialog.ask-panel[open]");
  const button = (name) => [...(panel()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  const composer = () => panel()?.querySelector("textarea");
  const talk = () => [...(panel()?.querySelectorAll("a") ?? [])].find((a) => a.textContent.startsWith("Open on Talk"))?.getAttribute("href");
  const open = async () => { document.querySelector(".ask-watch-open").click(); await until("the composer", composer); };
  const caretAtEnd = () => composer().selectionStart === composer().value.length && composer().selectionEnd === composer().value.length;
  const column = () => { const m = document.querySelector("main"), c = getComputedStyle(m), r = m.getBoundingClientRect(); return { width: Math.round(m.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight)), left: r.left + parseFloat(c.paddingLeft), right: r.right - parseFloat(c.paddingRight) }; };
  const sideways = () => [document.documentElement.scrollWidth - document.documentElement.clientWidth, ...[...panel().querySelectorAll(".talk-pane, .slideout-body")].map((e) => e.scrollWidth - e.clientWidth)];
`;

const first = `(async () => {
  ${helpers}
  await open();
  await sleep(100);
  const prefill = composer().value, before = talk(), focused = document.activeElement === composer();
  document.execCommand("insertText", false, "why is this stuck?");
  composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until("the replying state", () => panel().textContent.includes("the watchman is replying"));
  await until("the reply", () => panel().textContent.includes("Here is the plan."));
  await until("the proposal", () => button("Edit"));
  const after = talk(), url = location.pathname;
  button("Close ask the watch").click();
  await until("the panel to close", () => !panel());
  await open();
  const reopened = talk();
  await until("the proposal again", () => button("Edit"));
  button("Edit").click();
  await sleep(100);
  const edited = composer().value;
  const hits = await (await fetch("/api/mentions/shop%2FU1/messages")).json();
  return { prefill, focused, before, after, reopened, url, edited, mentioned: hits.map((h) => h.role + ":" + h.body), sideways: sideways() };
})()`;

const wide = `(async () => {
  ${helpers}
  const column0 = column();
  await open();
  await sleep(500);
  const box = panel().getBoundingClientRect();
  const x = button("Close ask the watch").getBoundingClientRect();
  const closable = button("Close ask the watch").contains(document.elementFromPoint(x.x + x.width / 2, x.y + x.height / 2));
  scrollTo(0, 300);
  await sleep(100);
  const scrolled = scrollY;
  const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.startsWith("Agents"));
  const r = tab.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  const reachable = tab.contains(hit);
  hit.click();
  await sleep(200);
  return { closable, thread: talk(), modal: panel()?.matches(":modal") ?? null, width: box.width, right: innerWidth - box.right, scrolled, reachable, url: location.pathname + location.search, sideways: sideways(), pageRight: document.querySelector(".story-split").getBoundingClientRect().right, left: box.left, column0, column: column() };
})()`;

const narrow = `(async () => {
  ${helpers}
  await open();
  await sleep(600);
  const box = panel().getBoundingClientRect();
  const shape = { prefill: composer().value, caret: caretAtEnd(), focused: document.activeElement === composer(), thread: talk(), modal: panel().matches(":modal"), left: box.left, width: box.width, viewport: document.documentElement.clientWidth, sideways: sideways() };
  button("Close ask the watch").click();
  await until("the panel to close", () => !panel());
  const closed = { dialogs: document.querySelectorAll("dialog.ask-panel").length, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  await open();
  await until("Go", () => button("Go"));
  button("Go").click();
  await until("the applied proposal", () => panel().textContent.includes("APPLIED"));
  return { ...shape, closed, applied: true, url: location.pathname };
})()`;

const reopen = `(async () => {
  ${helpers}
  const send = async (text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(composer(), text);
    composer().dispatchEvent(new Event("input", { bubbles: true }));
    composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await until("the send", () => composer().value === "" && /^\\/talk\\/\\d+$/.test(talk()));
  };
  const again = async () => {
    button("Close ask the watch").click();
    await until("the panel to close", () => !panel());
    await open();
    return talk();
  };
  await open();
  await sleep(100);
  const caretOnSaved = caretAtEnd();
  button("New conversation").click();
  await until("a new conversation", () => talk()?.startsWith("/talk?say="));
  await sleep(100);
  const caretOnNew = composer().value === "@shop/U1 " && caretAtEnd();
  await send("@shop/U1.1 what failed in that attempt?");
  const sent = talk();
  const afterRunMention = await again();
  await send("and without a mention");
  const afterPlain = await again();
  const other = await (await fetch("/api/threads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "@shop/U1 from another tab" }) })).json();
  const afterNewer = await again();
  return { caretOnSaved, caretOnNew, sent, afterRunMention, afterPlain, other: "/talk/" + other.thread.id, afterNewer };
})()`;

const project = `(async () => {
  ${helpers}
  const column0 = column();
  await open();
  await sleep(600);
  const latest = talk();
  button("New conversation").click();
  await until("a new conversation", () => talk()?.startsWith("/talk?say="));
  await sleep(100);
  const prefill = composer().value, caret = caretAtEnd(), empty = panel().textContent.includes("about this project");
  const box = panel().getBoundingClientRect();
  const x = button("Close ask the watch").getBoundingClientRect();
  const closable = button("Close ask the watch").contains(document.elementFromPoint(x.x + x.width / 2, x.y + x.height / 2));
  const shape = { latest, prefill, caret, empty, closable, modal: panel().matches(":modal"), left: box.left, right: innerWidth - box.right, width: box.width, viewport: document.documentElement.clientWidth, sideways: sideways(), headRight: document.querySelector(".page-head").getBoundingClientRect().right, column0, column: column() };
  button("Close ask the watch").click();
  await until("the panel to close", () => !panel());
  return { ...shape, closed: document.querySelectorAll("dialog.ask-panel").length, url: location.pathname };
})()`;

let failed = 0;
function check(name, width, script, expect, env = {}, path = "/p/shop/u/1") {
  const run = spawnSync(
    process.execPath,
    [join(root, "scripts/page-check.mjs"), "shot", `${origin}${path}`, "night", join(out, `ask-${name}.png`), String(width)],
    {
      encoding: "utf8",
      timeout: 90_000,
      env: { ...process.env, ...env, READY: ".ask-watch-open", INJECT: `localStorage.setItem("yagura.tour", "1")`, EVAL: script },
    },
  );
  const line = run.stdout?.split("\n").find((l) => l.startsWith("EVAL "));
  const m = line && line !== "EVAL undefined" ? JSON.parse(line.slice(5)) : null;
  const problems = m
    ? Object.entries(expect(m))
        .filter(([, ok]) => !ok)
        .map(([what]) => what)
    : [`no measurement: ${run.stdout} ${run.stderr || run.error}`];
  failed += problems.length;
  console.log(`${problems.length ? "FAIL" : "ok  "} ${name} ${width}px ${JSON.stringify(m)} ${problems.join("; ")}`);
}

check("send", 1440, first, (m) => ({
  "composer starts with the mention": m.prefill === "@shop/U1 " && m.focused,
  "starts as a new conversation": m.before.startsWith("/talk?say="),
  "saved on first send": /^\/talk\/\d+$/.test(m.after),
  "reopens the same conversation": m.reopened === m.after,
  "URL stayed on the unit": m.url === "/p/shop/u/1",
  "message records the mention": m.mentioned.includes("human:@shop/U1 why is this stuck?"),
  "Edit fills the composer": /^About proposal \d+: $/.test(m.edited),
  "no sideways scroll": m.sideways.every((n) => n <= 0),
}));
const room = (m, width) => {
  const target = Math.min(m.column0.right, m.left);
  return {
    "column keeps its left edge": Math.abs(m.column.left - m.column0.left) <= 1,
    "column clears the panel": width < 1280 || m.column.right <= m.left + 1,
    "column moves only as far as the panel needs": width < 1280 || (m.column.right <= target + 1 && m.column.right >= target - 20),
  };
};
for (const width of [1440, 1000])
  check("wide", width, wide, (m) => ({
    "opens the conversation that mentions the unit": /^\/talk\/\d+$/.test(m.thread),
    "is not modal": m.modal === false,
    "close button is not covered": m.closable,
    "sits on the right edge": Math.abs(m.right) <= 1 && m.left > 0,
    "page scrolls": m.scrolled > 0,
    "page is clickable": m.reachable && m.url === "/p/shop/u/1?tab=agents",
    "no sideways scroll": m.sideways.every((n) => n <= 0),
    "page makes room": width < 1280 || m.pageRight <= m.left + 1,
    ...room(m, width),
  }));
for (const width of [1280, 1728, 2560, 3200])
  check("wide", width, wide, (m) => ({
    "no sideways scroll": m.sideways.every((n) => n <= 0),
    "is not modal": m.modal === false,
    ...room(m, width),
  }));
check(
  "narrow",
  390,
  narrow,
  (m) => ({
    "caret is after the mention without focus": m.prefill === "@shop/U1 " && m.caret && !m.focused,
    "covers the page": m.modal && m.left === 0 && m.width === m.viewport,
    "no sideways scroll": m.sideways.every((n) => n <= 0),
    "closes cleanly": m.closed.dialogs === 0 && m.closed.sideways <= 0,
    "Go applies the proposal": m.applied,
    "URL stayed on the unit": m.url === "/p/shop/u/1",
  }),
  { TOUCH: "1" },
);
check("reopen", 1440, reopen, (m) => ({
  "caret is after the mention on open": m.caretOnSaved,
  "caret is after the mention on switching": m.caretOnNew,
  "returns after a run mention only": m.afterRunMention === m.sent,
  "returns after a message with no mention": m.afterPlain === m.sent,
  "a newer mention elsewhere wins": m.afterNewer === m.other && m.other !== m.sent,
}));
for (const width of [1440, 1000, 390, 1280, 1728, 2560, 3200])
  check(
    "project",
    width,
    project,
    (m) => ({
      "opens a conversation that mentions the project's unit": /^\/talk\/\d+$/.test(m.latest),
      "new conversation starts with the mention": m.prefill === "@shop " && m.caret,
      "empty state is about the project": m.empty,
      "close button is not covered": m.closable,
      "modal only when narrow": m.modal === width < 900,
      "sits where it should": width < 900 ? m.left === 0 && m.width === m.viewport : Math.abs(m.right) <= 1 && m.left > 0,
      "page makes room": width < 1280 || m.headRight <= m.left + 1,
      ...(width < 900 ? {} : room(m, width)),
      "no sideways scroll": m.sideways.every((n) => n <= 0),
      "closes without leaving the project": m.closed === 0 && m.url === "/p/shop",
    }),
    width < 900 ? { TOUCH: "1" } : {},
    "/p/shop",
  );
console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
