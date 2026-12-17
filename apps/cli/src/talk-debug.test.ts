import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { layout, openStore, setSetting } from "@yagura/core";
import { describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));

function talk(timebox: number, ...flags: string[]) {
  const home = mkdtempSync(join(tmpdir(), "yagura-talk-"));
  const bin = join(home, "silent-claude");
  writeFileSync(bin, "#!/bin/sh\nexec sleep 60\n");
  chmodSync(bin, 0o755);
  const db = openStore(layout({ home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true }).db);
  setSetting(db, "global", "", "harness.claude.bin", bin);
  setSetting(db, "global", "", "timebox.watchman_seconds", timebox);
  db.close();
  return spawnSync(process.execPath, [CLI, "talk", ...flags, "zebra-secret-message"], {
    env: { ...process.env, YAGURA_HOME: home, YAGURA_ROLE: undefined, YAGURA_DEBUG: undefined },
    encoding: "utf8",
  });
}

describe("yagura talk --debug", () => {
  it("traces a silent harness: start, pid, log file, and repeated waiting lines", () => {
    const run = talk(12, "--debug");
    expect(run.stderr).toMatch(/watchman thread 1: message 1 starting: harness claude, binary .*silent-claude, model .*, new session/);
    expect(run.stderr).toMatch(/agent process started, pid \d+; log .*\.jsonl/);
    const waits = [...run.stderr.matchAll(/still waiting on pid \d+: no output for (\d+) s/g)].map((m) => Number(m[1]));
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
    expect(run.stderr).not.toContain("zebra-secret-message");
    expect(run.stdout).not.toContain("·  watchman");
  }, 40_000);

  it("prints nothing extra without the flag", () => {
    const run = talk(1);
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("thread 1 · propose\n! the watchman ran out of time\n");
  }, 20_000);
});
