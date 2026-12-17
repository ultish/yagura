import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Bootstrap } from "./config.js";
import { effectiveSettings, setSetting } from "./config.js";
import { exportDefinitions, importDefinitions } from "./definitions.js";
import type { ProjectId, RepoId } from "./domain.js";
import { commitAll, git } from "./git.js";
import { layout } from "./paths.js";
import { getSpec, writeSpec } from "./spec.js";
import { RouteNeeded } from "./route.js";
import { addProject, getProject, getRepo, listProjects, openStore, projectRepos, renameProject, type Db } from "./store.js";

const author = { name: "yagura", email: "yagura@localhost" };
let root: string;

async function bare(name: string): Promise<string> {
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), name);
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", author);
  const path = join(root, `${name}.git`);
  await git(["clone", "--quiet", "--bare", seed, path]);
  return path;
}

function home(name: string): { db: Db; boot: Bootstrap } {
  const boot = { home: join(root, name), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true } as Bootstrap;
  return { db: openStore(layout(boot).db), boot };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yagura-defs-"));
});

async function seeded() {
  const src = home("src");
  const url = await bare("app");
  const { registerRepo } = await import("./repos.js");
  await registerRepo(src, { source: url });
  setSetting(src.db, "global", "", "max_attempts", 7);
  addProject(src.db, {
    id: "web",
    name: "web",
    goal: "ship the site",
    predicate: "site is live",
    repos: ["app" as RepoId],
    standing: false,
    mergePolicy: "auto",
    land: "push",
  });
  writeSpec(src.db, "web", "# Spec\n\nthe site.\n", "test");
  setSetting(src.db, "project", "web", "skills.work", ["pstack:tdd"]);
  return { src, url };
}

describe("export and import of settings, repos and projects", () => {
  it("keeps a renamed project's name through export and import", async () => {
    const { src } = await seeded();
    renameProject(src.db, "web" as ProjectId, "Public site");
    const dst = home("dst-renamed");
    await importDefinitions(dst, exportDefinitions(src.db));
    expect(getProject(dst.db, "web" as ProjectId)).toMatchObject({ id: "web", name: "Public site" });
  });

  it("exports the three parts and nothing about history", async () => {
    const { src, url } = await seeded();
    const doc = parseYaml(exportDefinitions(src.db)) as Record<string, any>;
    expect(doc.settings.global.max_attempts).toBe(7);
    expect(doc.repos).toEqual([{ id: "app", url, land: "push" }]);
    expect(doc.projects).toEqual([
      {
        id: "web",
        goal: "ship the site",
        predicate: "site is live",
        standing: false,
        repos: ["app"],
        merge: "auto",
        land: "push",
        spec: "# Spec\n\nthe site.\n",
        skills: { work: ["pstack:tdd"] },
      },
    ]);
    expect(Object.keys(doc).sort()).toEqual(["projects", "repos", "settings"]);
  });

  it("recreates everything on a fresh home, and a second run changes nothing and says what it skipped", async () => {
    const { src } = await seeded();
    const text = exportDefinitions(src.db);
    const dst = home("dst");

    const first = await importDefinitions(dst, text);
    expect(first.reposAdded).toEqual(["app"]);
    expect(first.projectsAdded).toEqual(["web"]);
    expect(first.settingsSet).toBeGreaterThan(0);
    expect(effectiveSettings(dst.db, {}).max_attempts?.value).toBe(7);
    expect(getRepo(dst.db, "app" as RepoId)).toMatchObject({ forge: "none", pushConfirmed: true });
    const p = getProject(dst.db, "web" as ProjectId);
    expect(p).toMatchObject({ goal: "ship the site", predicate: "site is live", standing: false, mergePolicy: "auto", land: "push" });
    expect(projectRepos(dst.db, p.id).map((r) => r.id)).toEqual(["app"]);
    expect(getSpec(dst.db, "web")?.text).toBe("# Spec\n\nthe site.\n");
    expect(effectiveSettings(dst.db, { projectId: p.id })["skills.work"]?.value).toEqual(["pstack:tdd"]);

    const before = exportDefinitions(dst.db);
    const second = await importDefinitions(dst, text);
    expect(second.reposAdded).toEqual([]);
    expect(second.projectsAdded).toEqual([]);
    expect(second.skipped).toEqual(["repo app: already registered", "project web: already exists"]);
    expect(exportDefinitions(dst.db)).toBe(before);
    expect(listProjects(dst.db)).toHaveLength(1);
  });

  it("leaves an existing project untouched even when the file differs", async () => {
    const { src } = await seeded();
    const text = exportDefinitions(src.db).replace("ship the site", "something else");
    const dst = home("dst");
    await importDefinitions(dst, exportDefinitions(src.db));
    await importDefinitions(dst, text);
    expect(getProject(dst.db, "web" as ProjectId).goal).toBe("ship the site");
  });

  it("refuses a remote repo with no merge route the way repo add does, and writes nothing", async () => {
    const dst = home("dst");
    const text = `settings:\n  global:\n    max_attempts: 9\nrepos:\n  - id: remote\n    url: https://example.com/team/remote.git\n`;
    await expect(importDefinitions(dst, text)).rejects.toBeInstanceOf(RouteNeeded);
    await expect(importDefinitions(dst, text)).rejects.toThrow(/yagura cannot tell how https:\/\/example.com\/team\/remote.git lands/);
    expect(effectiveSettings(dst.db, {}).max_attempts?.value).not.toBe(9);
  });
});
