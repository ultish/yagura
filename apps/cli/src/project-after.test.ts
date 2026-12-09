import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addRepo, layout, openStore } from "@yagura/core";
import { describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));

describe("yagura project new --after", () => {
  const home = mkdtempSync(join(tmpdir(), "yagura-after-"));
  const db = openStore(layout({ home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true }).db);
  addRepo(db, { id: "r", url: "/nowhere", defaultBranch: "main" });
  db.close();
  const create = (id: string, ...rest: string[]) =>
    spawnSync(process.execPath, [CLI, "project", "new", id, "--goal", "g", "--repo", "r", ...rest], {
      env: { ...process.env, YAGURA_HOME: home, YAGURA_ROLE: undefined },
      encoding: "utf8",
    });

  it("refuses a standing project, suggesting a unit dependency, and still takes one that closes itself", () => {
    expect(create("open").status).toBe(0);
    expect(create("ends", "--predicate", "done").status).toBe(0);

    const refused = create("next", "--predicate", "done", "--after", "ends", "--after", "open");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("next: after open, a standing project");
    expect(refused.stderr).toContain("open/U3");

    const accepted = create("next", "--predicate", "done", "--after", "ends");
    expect(accepted.stderr).toBe("");
    expect(accepted.status).toBe(0);
  });
});
