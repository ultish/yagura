import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { layout, openStore, setSetting } from "@yagura/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const AGENT = fileURLToPath(new URL("../../../packages/core/src/harness/fixtures/fake-agent.mjs", import.meta.url));
const page = readFileSync(fileURLToPath(new URL("../../../docs/api.md", import.meta.url)), "utf8");

const section = page.split(/^## /m).find((s) => s.startsWith("Walkthrough")) ?? "";
const steps = new Map(
  section
    .split(/^### /m)
    .slice(1)
    .map((s) => [s.split("\n")[0]!.replace(/^\d+\. /, ""), [...s.matchAll(/^```sh\n([\s\S]*?)^```/gm)].map((m) => m[1]!)]),
);

const home = mkdtempSync(join(tmpdir(), "yagura-walkthrough-"));
let daemon: ChildProcess;
let log = "";
const vars: Record<string, string> = {};
const ran = new Set<string>();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

// Runs one command block of the walkthrough exactly as printed. The .curlrc makes curl fail on any error status.
async function run(title: string, block = 0): Promise<string> {
  const script = steps.get(title)?.[block];
  if (!script) throw new Error(`the walkthrough has no command block ${block} under "${title}"`);
  ran.add(`${title}#${block}`);
  const { stdout } = await promisify(execFile)("bash", ["--norc", "--noprofile", "-euo", "pipefail", "-c", script], {
    env: { PATH: process.env.PATH, CURL_HOME: home, ...vars },
  }).catch((e: Error & { stdout: string }) => {
    throw new Error(`${e.message}${e.stdout}`);
  });
  return stdout;
}
const json = async <T>(title: string, block = 0) => JSON.parse(await run(title, block)) as T;

async function until<T>(what: string, read: () => Promise<T | undefined | null | false>): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const got = await read();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}\n${log}`);
}

interface ThreadView {
  thread: { id: number };
  busy: boolean;
  messages: { role: string }[];
  proposals: { id: number; state: string }[];
}
type Gate = { id: number; options: string[] };

const reply = () =>
  until("the watchman's reply", async () => {
    const view = await json<ThreadView>("Wait for the reply");
    return !view.busy && view.messages.at(-1)!.role !== "human" && view;
  });

async function request(): Promise<number> {
  vars.THREAD = String((await json<ThreadView>("Send a request")).thread.id);
  const proposal = (await reply()).proposals.find((p) => p.state === "pending")!;
  vars.PROPOSAL = String(proposal.id);
  return proposal.id;
}

beforeAll(async () => {
  writeFileSync(join(home, ".curlrc"), "fail-with-body\n");
  const bin = join(home, "fake-claude");
  writeFileSync(bin, `#!/bin/sh\nFAKE_MODE=engine exec "${process.execPath}" "${AGENT}" "$@"\n`);
  chmodSync(bin, 0o755);
  const port = await freePort();
  const db = openStore(layout({ home, skillsDir: "", bind: "", port, tokenFile: "", auth: true }).db);
  setSetting(db, "global", "", "harness.claude.bin", bin);
  db.close();
  vars.BASE = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YAGURA_")));
  daemon = spawn(process.execPath, [CLI, "daemon"], {
    env: {
      ...env,
      YAGURA_HOME: home,
      YAGURA_PORT: String(port),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@x",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@x",
    },
  });
  daemon.stdout!.on("data", (d) => (log += d));
  daemon.stderr!.on("data", (d) => (log += d));
  await until("the daemon", () =>
    fetch(`${vars.BASE}/api/health`).then(
      (r) => r.ok,
      () => false,
    ),
  );
}, 60_000);

afterAll(async () => {
  if (!daemon || daemon.exitCode !== null) return;
  const gone = new Promise((r) => daemon.once("exit", r));
  daemon.kill("SIGTERM");
  await gone;
});

describe("the walkthrough in docs/api.md", () => {
  it("drives a fresh daemon from a request to answered gates with every command accepted as written", async () => {
    expect(JSON.parse(await run("Check the daemon"))).toMatchObject({ ok: true });

    vars.SOURCE = join(home, "existing.git");
    const work = join(home, "work");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...args]);
    git("init", "-q", "-b", "main", work);
    git("-C", work, "commit", "-q", "--allow-empty", "-m", "start");
    git("clone", "-q", "--bare", work, vars.SOURCE);
    expect(await json("Register existing code (optional)")).toMatchObject({ repo: { id: "existing" } });

    const first = await request();
    await run("Answer the watchman");
    await reply();
    expect(await json("Apply or discard the proposal", 1)).toMatchObject({ id: first, state: "discarded" });

    await request();
    expect(await json("Apply or discard the proposal", 0)).toMatchObject({
      proposal: { state: "applied" },
      result: { projects: ["proto-a", "proto-b"] },
    });

    expect((await json<{ project: { id: string } }[]>("Follow projects and units", 0)).map((p) => p.project.id).sort()).toEqual(["proto-a", "proto-b"]);
    vars.PROJECT = "proto-a";
    const unit = await until("a unit", async () =>
      (await json<{ units: { seq: number; type: string }[] }>("Follow projects and units", 1)).units.find((u) => u.type === "work"),
    );
    vars.SEQ = String(unit.seq);
    await run("Follow projects and units", 2);
    expect((await json<{ type: string }[]>("Follow projects and units", 3)).length).toBeGreaterThan(0);
    await run("Follow projects and units", 4);

    const gate = () => until("an open gate", async () => (await json<Gate[]>("Answer gates", 0))[0]);
    const answered = await gate();
    vars.GATE = String(answered.id);
    vars.ANSWER = answered.options[0]!;
    expect(await json("Answer gates", 1)).toMatchObject({ state: "answered", answer: vars.ANSWER });
    vars.GATE = String((await gate()).id);
    expect(await json("Answer gates", 2)).toMatchObject({ state: "cancelled" });

    expect([...ran].sort()).toEqual([...steps].flatMap(([title, blocks]) => blocks.map((_, i) => `${title}#${i}`)).sort());
  }, 150_000);
});
