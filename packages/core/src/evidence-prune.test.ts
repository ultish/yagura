import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { setSetting, type Bootstrap } from "./config.js";
import type { AttemptId, ProjectId, RepoId, UnitId } from "./domain.js";
import { clearFinishedEvidence, evidenceUsage, isBuildLeftover, pruneEvidence } from "./evidence-prune.js";
import { artifactsDir, getEvidenceRun, readArtifact, runArtifacts, runEvidence } from "./evidence.js";
import { layout } from "./paths.js";
import { addProject, addRepo, addUnit, createAttempt, openStore, transitionUnit, updateAttempt, type Db } from "./store.js";

const project = "p" as ProjectId;
const DAY = 24 * 3_600_000;
let db: Db;
let boot: Bootstrap;
let checkout: string;

beforeEach(() => {
  boot = { home: mkdtempSync(join(tmpdir(), "yagura-prune-")), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  checkout = mkdtempSync(join(tmpdir(), "yagura-prune-checkout-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--allow-empty"], { cwd: checkout });
  addRepo(db, { id: "r", url: "/r", defaultBranch: "main" });
  addProject(db, { id: project, name: "p", goal: "g", predicate: "x", repos: ["r" as RepoId] });
});

function unit(): { id: UnitId; attempt: AttemptId } {
  const u = addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: [], timeboxSeconds: 60, maxAttempts: 1 });
  transitionUnit(db, u.id, "building");
  const attempt = createAttempt(db, u.id, "claude", null);
  updateAttempt(db, attempt.id, { role: "worker", worktreePath: checkout });
  return { id: u.id, attempt: attempt.id };
}

const save = (attemptId: AttemptId, files: Record<string, string>) =>
  runEvidence(db, boot, {
    attemptId,
    at: "head",
    label: "build/check",
    command: `cd "$YAGURA_EVIDENCE"; ${Object.entries(files)
      .map(([path, text]) => `mkdir -p "$(dirname ${path})"; printf %s '${text}' > ${path}`)
      .join("; ")}; echo printed`,
  });
const names = (run: number) =>
  runArtifacts(db, boot, run)
    .filter((a) => a.kind === "file")
    .map((a) => a.name)
    .sort();
const stored = () => readdirSync(artifactsDir(boot, project)).length;

describe("build and dependency folders", () => {
  it("tells them from evidence", () => {
    for (const p of ["node_modules/a/logo.png", "app/target/debug/app", "app/build/classes/A.class", "x/.gradle/c.bin"])
      expect(isBuildLeftover(p), p).toBe(true);
    for (const p of ["home.png", "build.log", "app/build/shots/home.png", "targets/list.txt", "bin"]) expect(isBuildLeftover(p), p).toBe(false);
  });

  it("never stores dependencies, and drops build output only once the unit is finished", async () => {
    const u = unit();
    const run = await save(u.attempt, { "node_modules/x/i.js": "1", "app/build/A.class": "2", "app/build/home.png": "3", "notes.txt": "4" });
    expect(names(run.id)).toEqual(["app/build/A.class", "app/build/home.png", "notes.txt"]);
    expect((await pruneEvidence(db, boot)).files).toBe(0);
    transitionUnit(db, u.id, "dropped");
    expect(await pruneEvidence(db, boot)).toEqual({ files: 1, bytes: 1, more: false });
    expect(names(run.id)).toEqual(["app/build/home.png", "notes.txt"]);
    expect(getEvidenceRun(db, run.id).filesDeleted).toBe(1);
  });
});

describe("keeping a finished unit's files", () => {
  it("keeps them for ever unless told how long", async () => {
    const u = unit();
    const run = await save(u.attempt, { "home.png": "shot" });
    transitionUnit(db, u.id, "dropped");
    await pruneEvidence(db, boot, { now: Date.now() + 1000 * DAY });
    expect(names(run.id)).toEqual(["home.png"]);
  });

  it("deletes them the set number of days after the unit finished, and never an open unit's", async () => {
    setSetting(db, "project", project, "evidence.keep_days", 30);
    const [done, open] = [unit(), unit()];
    const [a, b] = [await save(done.attempt, { "home.png": "one" }), await save(open.attempt, { "home.png": "two" })];
    transitionUnit(db, done.id, "dropped");
    await pruneEvidence(db, boot, { now: Date.now() + 29 * DAY });
    expect(names(a.id)).toEqual(["home.png"]);
    await pruneEvidence(db, boot, { now: Date.now() + 31 * DAY });
    expect([names(a.id), names(b.id)]).toEqual([[], ["home.png"]]);
    expect(readArtifact(db, boot, a.stdoutArtifactId!).toString()).toBe("printed\n");
  });

  it("cleans up on request, keeping content an open unit also saved", async () => {
    const [done, open] = [unit(), unit()];
    await save(done.attempt, { "same.png": "shared", "own.png": "mine!" });
    const kept = await save(open.attempt, { "same.png": "shared" });
    transitionUnit(db, done.id, "dropped");
    const before = stored();
    expect(evidenceUsage(db).finished).toEqual({ bytes: 5, files: 2, units: 1 });
    expect(await clearFinishedEvidence(db, boot)).toEqual({ files: 2, bytes: 5 });
    expect(stored()).toBe(before - 1);
    const same = runArtifacts(db, boot, kept.id).find((a) => a.name === "same.png")!;
    expect(readArtifact(db, boot, same.id).toString()).toBe("shared");
    expect(evidenceUsage(db).finished).toEqual({ bytes: 0, files: 0, units: 0 });
  });
});
