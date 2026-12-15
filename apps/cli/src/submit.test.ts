import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addProject, addRepo, layout, openStore, type ProjectId, type RepoId } from "@yagura/core";
import { describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));

describe("yagura submit", () => {
  const home = mkdtempSync(join(tmpdir(), "yagura-submit-"));
  const db = openStore(layout({ home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true }).db);
  addRepo(db, { id: "svc", url: "/nowhere", defaultBranch: "main" });
  addRepo(db, { id: "lib", url: "/nowhere2", defaultBranch: "main" });
  addProject(db, { id: "billing" as ProjectId, name: "B", goal: "bill", predicate: "x", repos: ["svc" as RepoId] });
  addProject(db, { id: "tools" as ProjectId, name: "T", goal: "tool", predicate: "x", repos: ["lib" as RepoId] });
  db.close();
  const yagura = (...a: string[]) =>
    spawnSync(process.execPath, [CLI, ...a], { env: { ...process.env, YAGURA_HOME: home, YAGURA_ROLE: undefined }, encoding: "utf8" });
  const file = (name: string, body: unknown) => {
    const p = join(home, name);
    writeFileSync(p, JSON.stringify(body));
    return p;
  };
  const unit = (key: string, repo: string, extra = {}) => ({ key, repo, title: key, goal: `do ${key}`, acceptance: [`${key} works`], ...extra });

  it("lists projects and repos with show", () => {
    const out = yagura("show").stdout;
    expect(out).toContain("billing [active] repos: svc");
    expect(out).toContain("tools [active] repos: lib");
    expect(out).toContain("svc (/nowhere)");
    expect(out).toContain("lib (/nowhere2)");
  });

  it("refuses an after on a later unit and adds nothing, then adds the ordered submission", () => {
    const bad = yagura("submit", file("bad.json", [{ project: "billing", units: [unit("a", "svc", { after: ["b"] }), unit("b", "svc")] }]));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('unit a comes after "b"');
    expect(yagura("show", "billing").stdout).not.toContain("U1");

    const ok = yagura(
      "submit",
      file("ok.json", [
        { project: "tools", units: [unit("fix", "lib")] },
        { project: "billing", units: [unit("a", "svc", { after: ["tools/fix"] }), unit("b", "svc", { after: ["a"] })] },
      ]),
    );
    expect(ok.stderr).toBe("");
    expect(ok.stdout).toBe("tools: added U1\nbilling: added U1, U2\n");
    expect(yagura("show", "billing").stdout).toContain("U2");
    expect(yagura("show", "billing").stdout).toContain("(after tools/U1)");
  });
});
