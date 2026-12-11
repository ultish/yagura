import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const run = (home: string, ...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, YAGURA_HOME: home, YAGURA_ROLE: undefined }, encoding: "utf8" });
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

describe("yagura export and import", () => {
  it("round-trips through a fresh home, reports skips on the rerun, and refuses an unroutable repo", () => {
    const root = mkdtempSync(join(tmpdir(), "yagura-exp-"));
    const seed = join(root, "seed");
    mkdirSync(seed);
    writeFileSync(join(seed, "a.txt"), "a");
    git(seed, "init", "-q", "-b", "main");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const bare = join(root, "app.git");
    git(root, "clone", "-q", "--bare", seed, bare);

    const a = join(root, "a");
    expect(run(a, "repo", "add", bare).status).toBe(0);
    expect(run(a, "project", "new", "web", "--goal", "ship it", "--predicate", "shipped", "--repo", "app", "--merge", "auto").status).toBe(0);
    expect(run(a, "set", "max_attempts", "7").status).toBe(0);
    const out = run(a, "export");
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("max_attempts: 7");
    expect(out.stdout).toContain("goal: ship it");
    const file = join(root, "defs.yaml");
    writeFileSync(file, out.stdout);

    const b = join(root, "b");
    const first = run(b, "import", file);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("added 1 repo(s), 1 project(s)");
    expect(run(b, "export").stdout).toBe(out.stdout);

    const second = run(b, "import", file);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("added 0 repo(s), 0 project(s)");
    expect(second.stdout).toContain("skipped repo app: already registered");
    expect(second.stdout).toContain("skipped project web: already exists");
    expect(run(b, "export").stdout).toBe(out.stdout);

    const bad = join(root, "bad.yaml");
    writeFileSync(bad, "repos:\n  - id: remote\n    url: https://example.com/team/remote.git\n");
    const refused = run(join(root, "c"), "import", bad);
    const added = run(join(root, "d"), "repo", "add", "https://example.com/team/remote.git");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr.split("\n")[0]).toBe(added.stderr.split("\n")[0]);
  });
});
