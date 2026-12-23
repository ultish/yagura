import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attemptRecorder } from "./agent.js";
import type { EnvironmentId, ProjectId, RepoId } from "./domain.js";
import { setValue } from "./envvalues.js";
import { evidenceCli } from "./evidence-cli.js";
import { readArtifact, runArtifacts, runEvidence, sweepEvidence } from "./evidence.js";
import { layout } from "./paths.js";
import { addEnvironment, addProject, addRepo, addUnit, createAttempt, openStore, updateAttempt } from "./store.js";

describe("evidence run", () => {
  it("refuses a caller that does not hold the attempt's token", async () => {
    const home = mkdtempSync(join(tmpdir(), "yagura-evtoken-"));
    const db = openStore(layout({ home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true }).db);
    addRepo(db, { id: "r", url: "/r", defaultBranch: "main" });
    addProject(db, { id: "p", name: "p", goal: "g", predicate: "x", repos: ["r" as RepoId] });
    const unit = addUnit(db, {
      projectId: "p" as ProjectId,
      type: "work",
      repoId: "r" as RepoId,
      goal: "g",
      acceptance: [],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    const attempt = createAttempt(db, unit.id, "claude", null);
    updateAttempt(db, attempt.id, { role: "judge" });
    const { YAGURA_EVIDENCE_TOKEN: token } = attemptRecorder(db, { attempt, unit, projectId: "p" as ProjectId, role: "judge" }).env;
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    db.close();
    const run = (t: string | undefined) =>
      evidenceCli(["run", "--", "true"], {
        ...process.env,
        YAGURA_HOME: home,
        YAGURA_ATTEMPT: String(attempt.id),
        YAGURA_EVIDENCE_TOKEN: t,
      });
    const refused = { code: 2, output: "evidence run refused: YAGURA_EVIDENCE_TOKEN does not match this attempt's session\n" };
    expect(await run("0".repeat(48))).toEqual(refused);
    expect(await run(undefined)).toEqual(refused);
    await expect(run(token)).rejects.toThrow(/has no checkout/);
  });

  it("runs a recorded command with the environment's values", async () => {
    const home = mkdtempSync(join(tmpdir(), "yagura-evenv-"));
    const boot = { home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
    const db = openStore(layout(boot).db);
    const checkout = mkdtempSync(join(tmpdir(), "yagura-evenv-checkout-"));
    writeFileSync(join(checkout, "f.txt"), "x");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
    ])
      execFileSync("git", args, { cwd: checkout });
    addEnvironment(db, { id: "e", name: "e", provider: "local-process", capacity: 1 });
    setValue(db, "e" as EnvironmentId, { name: "NEXUS_URL", value: "file:///maven" });
    addRepo(db, { id: "r", url: "/r", defaultBranch: "main" });
    addProject(db, { id: "p", name: "p", goal: "g", predicate: "x", repos: ["r" as RepoId], environmentId: "e" as EnvironmentId });
    const unit = addUnit(db, {
      projectId: "p" as ProjectId,
      type: "work",
      repoId: "r" as RepoId,
      goal: "g",
      acceptance: [],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    const attempt = createAttempt(db, unit.id, "claude", null);
    updateAttempt(db, attempt.id, { role: "worker", worktreePath: checkout });
    const run = await runEvidence(db, boot, { attemptId: attempt.id, at: "head", command: 'printf %s "$NEXUS_URL"' });
    expect(readArtifact(db, boot, run.stdoutArtifactId!).toString()).toBe("file:///maven");
    expect(run.page).toBeNull();
    const tagged = await runEvidence(db, boot, { attemptId: attempt.id, at: "head", page: "orders-api", command: "true" });
    expect(tagged.page).toBe("orders-api");
    expect(db.prepare("SELECT page FROM evidence_runs WHERE id = ?").get(tagged.id)).toEqual({ page: "orders-api" });
    db.close();
  });
});

describe("a run's evidence folder", () => {
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "yagura-evdir-"));
    const boot = { home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
    const db = openStore(layout(boot).db);
    const checkout = mkdtempSync(join(tmpdir(), "yagura-evdir-checkout-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--allow-empty"], { cwd: checkout });
    addRepo(db, { id: "r", url: "/r", defaultBranch: "main" });
    addProject(db, { id: "p", name: "p", goal: "g", predicate: "x", repos: ["r" as RepoId] });
    const unit = addUnit(db, {
      projectId: "p" as ProjectId,
      type: "work",
      repoId: "r" as RepoId,
      goal: "g",
      acceptance: [],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    const attempt = createAttempt(db, unit.id, "claude", null);
    updateAttempt(db, attempt.id, { role: "worker", worktreePath: checkout });
    const run = (command: string, maxBytes?: number) => runEvidence(db, boot, { attemptId: attempt.id, at: "head", command, maxBytes, timeoutSeconds: 20 });
    const folders = () => readdirSync(home).filter((n) => n.startsWith("evidence-tmp-"));
    return { home, boot, db, run, folders };
  };

  it("keeps the files and removes the folder", async () => {
    const { boot, db, run, folders } = setup();
    const r = await run('echo hi > "$YAGURA_EVIDENCE/a.txt"');
    expect(r.exitCode).toBe(0);
    expect(runArtifacts(db, boot, r.id).map((a) => a.name)).toContain("a.txt");
    expect(folders()).toEqual([]);
  });

  it("removes the folder when its files cannot be kept", async () => {
    const { run, folders } = setup();
    await expect(run('ln -s /nowhere/at/all "$YAGURA_EVIDENCE/dangling"')).rejects.toThrow(/ENOENT/);
    expect(folders()).toEqual([]);
  });

  it("stops a run that keeps writing, and never counts it as a pass", async () => {
    const { boot, db, run, folders } = setup();
    const began = Date.now();
    const r = await run('trap "exit 0" TERM; while :; do head -c 20000 /dev/zero >> "$YAGURA_EVIDENCE/flow.log"; sleep 0.05; done', 100_000);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(r).toMatchObject({ exitCode: null, timedOut: false });
    expect(readArtifact(db, boot, r.stderrArtifactId!).toString()).toMatch(/yagura stopped this run.*flow\.log/);
    expect(runArtifacts(db, boot, r.id).filter((a) => a.kind === "file")).toEqual([]);
    expect(folders()).toEqual([]);
  });

  it("refuses a run that passed the limit and ended before anyone looked", async () => {
    const { run } = setup();
    expect((await run('head -c 200000 /dev/zero > "$YAGURA_EVIDENCE/big"', 100_000)).exitCode).toBeNull();
  });

  it("sweeps folders whose run is gone and leaves live ones", async () => {
    const { home, boot } = setup();
    const dead = Number(execFileSync("sh", ["-c", "echo $$"]).toString());
    const make = (name: string, ageHours = 0) => {
      const path = join(home, name);
      mkdirSync(path);
      writeFileSync(join(path, "log"), "x");
      const at = new Date(Date.now() - ageHours * 3_600_000);
      utimesSync(path, at, at);
      return path;
    };
    const live = make(`evidence-tmp-${process.pid}-AbCdE1`, 48);
    const orphan = make(`evidence-tmp-${dead}-AbCdE2`);
    const oldUnowned = make("evidence-tmp-AbCdE3", 48);
    const newUnowned = make("evidence-tmp-AbCdE4", 1);
    expect(await sweepEvidence(boot)).toBe(2);
    expect([live, orphan, oldUnowned, newUnowned].map((p) => existsSync(p))).toEqual([true, false, false, true]);
  });
});
