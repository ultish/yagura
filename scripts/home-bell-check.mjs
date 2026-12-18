// Lays out the home page's bell in headless Chrome against a real daemon on a throwaway home, with the bell answer faked (exit 1 on any failure). Build first: pnpm -r build.
//   node scripts/home-bell-check.mjs [screenshot dir]
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.argv[2] ?? process.env.YAGURA_EVIDENCE ?? mkdtempSync(join(tmpdir(), "home-bell-"));
mkdirSync(out, { recursive: true });

const port = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
for (const key of Object.keys(process.env)) if (key.startsWith("YAGURA_")) delete process.env[key];
process.env.YAGURA_HOME = mkdtempSync(join(tmpdir(), "home-bell-home-"));
process.env.YAGURA_PORT = String(port);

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

const fakeBell = (n) => `(() => {
  const items = Array.from({ length: ${n} }, (_, i) => ({ kind: "proposal", id: "p" + i, threadId: "t" + i, summary: "Proposal number " + (i + 1), proposalId: i + 1, threadTitle: "A thread" }));
  const real = window.fetch;
  window.fetch = (input, init) => (String(input).startsWith("/api/bell") ? Promise.resolve(new Response(JSON.stringify(items), { headers: { "content-type": "application/json" } })) : real(input, init));
  localStorage.setItem("yagura.tour", "1");
})()`;

const measure = `(() => {
  const section = document.querySelector('section[aria-labelledby="bell"]');
  const head = section.querySelector(".gh").getBoundingClientRect();
  const rows = [...section.querySelectorAll(":scope > .item")].map((r) => r.getBoundingClientRect());
  const empty = section.querySelector(".empty")?.getBoundingClientRect();
  return {
    sectionHeight: Math.round(section.getBoundingClientRect().height),
    headToFirstRow: rows[0] ? Math.round(rows[0].top - head.bottom) : null,
    rowGaps: rows.slice(1).map((r, i) => Math.round(r.top - rows[i].bottom)),
    rowHeights: rows.map((r) => Math.round(r.height)),
    headToEmpty: empty ? Math.round(empty.top - head.bottom) : null,
    spareBelow: rows.length ? Math.round(section.getBoundingClientRect().bottom - rows.at(-1).bottom) : null,
  };
})()`;

let failed = 0;
const cases = [
  { name: "one item, wide", n: 1, width: 1440 },
  { name: "three items, wide", n: 3, width: 1440 },
  { name: "empty, wide", n: 0, width: 1440 },
  { name: "one item, narrow", n: 1, width: 390 },
];
for (const { name, n, width } of cases) {
  const shot = join(out, `home-bell-${n}-${width}.png`);
  const run = spawnSync(process.execPath, [join(root, "scripts/page-check.mjs"), "shot", origin, "night", shot, String(width)], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, READY: n ? ".item" : ".empty", INJECT: fakeBell(n), EVAL: `new Promise((r) => setTimeout(() => r(${measure}), 500))` },
  });
  const line = run.stdout?.split("\n").find((l) => l.startsWith("EVAL "));
  const m = line && JSON.parse(line.slice(5));
  const problems = [];
  if (!m) problems.push(`no measurement: ${run.stderr || run.error}`);
  else {
    if (n && m.headToFirstRow > 12) problems.push(`first item is ${m.headToFirstRow}px under the header`);
    if (m.rowGaps.some((g) => g > 12)) problems.push(`rows are ${m.rowGaps} px apart`);
    if (n && m.rowHeights.some((h) => h > 120)) problems.push(`a row is ${Math.max(...m.rowHeights)}px tall`);
    if (!n && m.headToEmpty > 40) problems.push(`empty note is ${m.headToEmpty}px under the header`);
  }
  failed += problems.length;
  console.log(`${problems.length ? "FAIL" : "ok  "} ${name} ${JSON.stringify(m)} ${problems.join("; ")}`);
}
console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
