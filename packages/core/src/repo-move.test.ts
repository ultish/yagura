import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { ProjectId, RepoId } from "./domain.js";
import { commitAll, git } from "./git.js";
import { layout } from "./paths.js";
import { moveUpstream, planUpstreamMove, RepoMoveBlocked } from "./repo-move.js";
import { registerRepo } from "./repos.js";
import { addProject, addUnit, getRepo, openStore, transitionUnit, type Db } from "./store.js";

const author = { name: "yagura", email: "yagura@localhost" };

let root: string;
let db: Db;
let boot: Bootstrap;
let origin: string;

async function seed(name: string): Promise<string> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  await git(["init", "--quiet", "-b", "main"], { cwd: dir });
  await commitAll(dir, "init", author);
  return dir;
}

async function emptyBare(name: string): Promise<string> {
  const path = join(root, `${name}.git`);
  await git(["init", "--quiet", "--bare", "-b", "main", path]);
  return path;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-move-"));
  boot = { home: join(root, "home"), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  origin = join(root, "kame.git");
  await git(["clone", "--quiet", "--bare", await seed("kame-seed"), origin]);
  await registerRepo({ db, boot }, { source: origin, id: "kame", land: "push" });
});

const id = "kame" as RepoId;

describe("moving a repo's upstream", () => {
  it("copies its history to an empty repo, then points at it", async () => {
    const target = await emptyBare("github");
    const plan = await planUpstreamMove(db, boot, id, target);
    expect(plan).toMatchObject({ remote: "empty", commits: 1, branches: 1, blockers: [] });
    expect(await git(["rev-parse", "main"], { gitDir: target }).catch(() => "none")).toBe("none");

    await moveUpstream(db, boot, id, target);
    expect(getRepo(db, id).url).toBe(target);
    expect(await git(["rev-parse", "main"], { gitDir: target })).toBe(await git(["rev-parse", "main"], { gitDir: origin }));
  });

  it("copies only what the new address lacks when it is behind", async () => {
    const target = await emptyBare("github");
    await git(["push", "--quiet", target, "main"], { gitDir: origin });
    const work = join(root, "work");
    await git(["clone", "--quiet", origin, work]);
    writeFileSync(join(work, "a.txt"), "a\n");
    await commitAll(work, "more", author);
    await git(["push", "--quiet", "origin", "main"], { cwd: work });
    const plan = await planUpstreamMove(db, boot, id, target);
    expect(plan).toMatchObject({ remote: "behind", commits: 1, blockers: [] });
  });

  it("refuses a repo that already has its own history, and changes nothing", async () => {
    const target = join(root, "github.git");
    await git(["clone", "--quiet", "--bare", await seed("github-seed"), target]);
    const plan = await planUpstreamMove(db, boot, id, target);
    expect(plan.remote).toBe("diverged");
    expect(plan.blockers[0]).toMatch(/history this repo does not/);
    await expect(moveUpstream(db, boot, id, target)).rejects.toBeInstanceOf(RepoMoveBlocked);
    expect(getRepo(db, id).url).toBe(origin);
  });

  it("refuses an address it cannot read", async () => {
    const plan = await planUpstreamMove(db, boot, id, join(root, "nowhere.git"));
    expect(plan.remote).toBe("unreachable");
    expect(plan.blockers[0]).toMatch(/cannot read .*nowhere\.git/);
  });

  it("refuses while a unit is being built here, and moves once it is done", async () => {
    const target = await emptyBare("github");
    addProject(db, { id: "p", name: "p", goal: "g", predicate: "d", repos: [id] });
    const unit = addUnit(db, {
      projectId: "p" as ProjectId,
      type: "work",
      repoId: id,
      goal: "do it",
      acceptance: ["it works"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    transitionUnit(db, unit.id, "building");
    const plan = await planUpstreamMove(db, boot, id, target);
    expect(plan.blockers[0]).toMatch(/p U1 is being built or judged here/);
    await expect(moveUpstream(db, boot, id, target)).rejects.toBeInstanceOf(RepoMoveBlocked);
    expect(getRepo(db, id).url).toBe(origin);
    transitionUnit(db, unit.id, "stuck");
    expect((await planUpstreamMove(db, boot, id, target)).blockers).toEqual([]);
  });
});
