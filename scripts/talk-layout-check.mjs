// Lays out the talk page in headless Chrome against a real daemon on a throwaway home (exit 1 on any failure). Build first: pnpm -r build.
//   node scripts/talk-layout-check.mjs [screenshot dir]
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addDecision, addMessage, addQuestion, createThread, layout, loadBootstrap, openStore } from "../packages/core/dist/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.argv[2] ?? process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "talk-shots-"));
mkdirSync(out, { recursive: true });

const port = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
for (const key of Object.keys(process.env)) if (key.startsWith("YAGURA_")) delete process.env[key];
process.env.YAGURA_HOME = mkdtempSync(join(tmpdir(), "talk-home-"));
process.env.YAGURA_PORT = String(port);

const db = openStore(layout(loadBootstrap()).db);
const thread = createThread(db, { title: "Layout of a thread with many decisions" });
const longPath = "apps/web/src/pages/a-very-long-unbroken-file-name-that-has-to-wrap-inside-the-panel.tsx";
const message = addMessage(db, { threadId: thread.id, role: "human", body: `Look at ${longPath}` });
const decide = (text, supersedes) => addDecision(db, { threadId: thread.id, text, sourceMessageId: message.id, supersedes });
const first = [decide("Keep the old width"), decide("Keep the old count")];
decide(`Widen the panels, see ${longPath}`, first[0].id);
decide("Drop the count to its own line", first[1].id);
for (let i = 0; i < 9; i++) decide(`Settled point number ${i + 1}`);
addQuestion(db, { threadId: thread.id, text: `What about ${longPath}?`, sourceMessageId: message.id });
db.close();

const daemon = spawn(process.execPath, [join(root, "apps/cli/dist/main.js"), "daemon"], { stdio: "ignore", env: process.env });
process.on("exit", () => daemon.kill());
const origin = `http://127.0.0.1:${port}`;
let up = false;
for (let i = 0; i < 100 && !up; i++) {
  await new Promise((r) => setTimeout(r, 100));
  up = await fetch(`${origin}/api/threads/${thread.id}`).then(
    (r) => r.ok,
    () => false,
  );
}
if (!up) throw new Error("the daemon did not come up");

const measure = `(() => {
  const heading = [...document.querySelectorAll("h2")].find((h) => h.textContent === "Decisions" && h.getClientRects().length);
  const count = heading.nextElementSibling;
  const range = document.createRange();
  range.selectNodeContents(heading);
  const h = heading.getBoundingClientRect(), c = count.getBoundingClientRect();
  const column = document.querySelector("main.talk > section").getBoundingClientRect();
  return {
    count: count.textContent,
    headingLines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
    countPlace: c.top >= h.bottom - 1 ? "below" : c.left >= h.right && c.top < h.bottom ? "beside" : "overlapping",
    panels: [...document.querySelectorAll(".talk-side, .slideout[open] .slideout-body")].map((e) => ({ width: e.getBoundingClientRect().width, overflow: e.scrollWidth - e.clientWidth })),
    gutters: [column.left, document.documentElement.clientWidth - column.right],
  };
})()`;

let failed = 0;
const cases = [
  { width: 390, narrow: true },
  { width: 900, narrow: true },
  { width: 1000, panel: 240 },
  { width: 1180, panel: 240 },
  { width: 1181, panel: 300 },
  { width: 1440, panel: 300 },
  { width: 2560, panel: 420 },
];
for (const { width, narrow, panel } of cases) {
  const shot = join(out, `talk-${width}.png`);
  const run = spawnSync(process.execPath, [join(root, "scripts/page-check.mjs"), "shot", `${origin}/talk/${thread.id}`, "night", shot, String(width)], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      READY: narrow ? ".talk-bar-btn + .talk-bar-btn" : ".talk-ledger h2",
      INJECT: `localStorage.setItem("yagura.tour", "1")`,
      EVAL: narrow ? `new Promise((r) => { document.querySelectorAll(".talk-bar-btn")[1].click(); setTimeout(() => r(${measure}), 600); })` : measure,
    },
  });
  const line = run.stdout?.split("\n").find((l) => l.startsWith("EVAL "));
  const m = line && JSON.parse(line.slice(5));
  const problems = [];
  if (!m) problems.push(`no measurement: ${run.stderr || run.error}`);
  else {
    if (m.count !== "11 active · 2 superseded") problems.push(`count reads ${m.count}`);
    if (m.headingLines !== 1) problems.push(`"Decisions" is on ${m.headingLines} lines`);
    if (m.countPlace === "overlapping") problems.push("count is neither beside nor below the heading");
    if (m.panels.some((p) => p.overflow > 0)) problems.push("a panel overflows sideways");
    if (!narrow) {
      if (m.panels.length !== 2 || m.panels.some((p) => Math.abs(p.width - panel) > 1)) problems.push(`panels are not both ${panel}px`);
      if (Math.abs(m.gutters[0] - m.gutters[1]) > 1) problems.push("conversation is not centred");
    }
  }
  failed += problems.length;
  console.log(`${problems.length ? "FAIL" : "ok  "} ${width}px ${JSON.stringify(m)} ${problems.join("; ")}`);
}
console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
