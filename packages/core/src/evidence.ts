import { debug } from "./debug.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { removeCheckout, stopProcessGroup } from "./cleanup.js";
import type { Bootstrap } from "./config.js";
import type { ArtifactId, AttemptId, ProjectId, Sha } from "./domain.js";
import { git, headSha, restorePristine } from "./git.js";
import { activeLease } from "./leases.js";
import { alive } from "./lock.js";
import { layout } from "./paths.js";
import { builtBefore, unitEnv } from "./publish.js";
import { getAttempt, getProject, getRepo, getUnit, now, recordEvent, type Db } from "./store.js";

const MAX_CAPTURE = 5 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;
export const MAX_EVIDENCE_BYTES = 1024 ** 3;
const WATCH_MS = 1_000;
const UNOWNED_KEEP_MS = 24 * 3_600_000;

export type At = "base" | "head";

export interface EvidenceRun {
  id: number;
  attemptId: AttemptId;
  at: At;
  sha: Sha;
  label: string;
  // The verification-guide page this run drove, when the agent said so.
  page: string | null;
  // Files the run saved that a clean-up has deleted since.
  filesDeleted: number;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  tampered: boolean;
  durationMs: number;
  stdoutArtifactId: ArtifactId | null;
  stderrArtifactId: ArtifactId | null;
}

export const artifactsDir = (boot: Bootstrap, projectId: ProjectId) => join(boot.home, "projects", projectId, "artifacts");

export function putArtifact(
  db: Db,
  boot: Bootstrap,
  a: { projectId: ProjectId; attemptId: AttemptId; kind: string; label: string; data: Buffer; evidenceRunId?: number },
): ArtifactId {
  const sha256 = createHash("sha256").update(a.data).digest("hex");
  const dir = artifactsDir(boot, a.projectId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sha256);
  if (!existsSync(path)) writeFileSync(path, a.data);
  return Number(
    db
      .prepare("INSERT INTO artifacts (sha256, attempt_id, source, kind, label, bytes, evidence_run_id, created_at) VALUES (?, ?, 'daemon', ?, ?, ?, ?, ?)")
      .run(sha256, a.attemptId, a.kind, a.label, a.data.length, a.evidenceRunId ?? null, now()).lastInsertRowid,
  ) as ArtifactId;
}

export const baseWorktree = (headWorktree: string) => `${headWorktree}.base`;

// Downloaded or cached by a tool, never evidence: a run that copies a whole checkout would store them file by file.
export const DEPENDENCY_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".pnpm-store",
  ".yarn",
  ".gradle",
  ".kotlin",
  ".m2",
  ".cargo",
  ".venv",
  "site-packages",
  "__pycache__",
  ".git",
  ".cache",
  ".vite",
  ".turbo",
  ".next",
]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (!statSync(p).isDirectory()) return [p];
    return DEPENDENCY_DIRS.has(name) ? [] : walk(p);
  });
}

const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

// The command is still writing here, so a file can vanish between the listing and the look at it.
function folderSize(dir: string): { bytes: number; largest: { path: string; bytes: number } | null } {
  let bytes = 0;
  let largest: { path: string; bytes: number } | null = null;
  const visit = (at: string) => {
    try {
      const st = lstatSync(at);
      if (st.isDirectory()) for (const name of readdirSync(at)) visit(join(at, name));
      else {
        bytes += st.size;
        if (!largest || st.size > largest.bytes) largest = { path: relative(dir, at), bytes: st.size };
      }
    } catch (e) {
      if (!gone(e)) throw e;
    }
  };
  visit(dir);
  return { bytes, largest };
}

const mb = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`;

function overLimit(dir: string, limit: number): string | null {
  const { bytes, largest } = folderSize(dir);
  if (bytes <= limit) return null;
  return `yagura stopped this run and kept none of its files: $YAGURA_EVIDENCE grew to ${mb(bytes)}, over the ${mb(limit)} limit. The largest file was ${largest!.path} (${mb(largest!.bytes)}). A log that is printed into itself grows without end: check that nothing reads a file its own output is saved to.`;
}

const TMP_PREFIX = "evidence-tmp-";

// A run's folder carries the pid of the process that will delete it. One without a pid was made before that, so only its age tells.
export async function sweepEvidence(boot: Bootstrap, log: (line: string) => void = () => {}): Promise<number> {
  if (!existsSync(boot.home)) return 0;
  let removed = 0;
  for (const name of readdirSync(boot.home)) {
    const m = /^evidence-tmp-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(name);
    if (!m) continue;
    const path = join(boot.home, name);
    const modified = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (modified === undefined) continue;
    if (m[1] ? alive(Number(m[1])) : Date.now() - modified < UNOWNED_KEEP_MS) continue;
    const error = await removeCheckout(path);
    if (error === null) removed++;
    else log(`✗ could not remove the evidence folder ${path}, will try again: ${error}`);
  }
  return removed;
}

export function runShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutSeconds: number,
  opts: { reapLeftovers?: boolean; stopWhen?: () => string | null } = {},
): Promise<{ exitCode: number | null; timedOut: boolean; stopped: string | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const began = Date.now();
    debug(() => `run: ${command.replace(/\s+/g, " ").slice(0, 110)}`);
    child.on("close", (code) => debug(() => `run exited ${code} after ${Date.now() - began} ms`));
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    child.stdout.on("data", (d: Buffer) => outLen < MAX_CAPTURE && (out.push(d), (outLen += d.length)));
    child.stderr.on("data", (d: Buffer) => errLen < MAX_CAPTURE && (err.push(d), (errLen += d.length)));
    let timedOut = false;
    let reaped = Promise.resolve();
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid && child.exitCode === null) {
        try {
          process.kill(-child.pid, sig);
        } catch {}
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutSeconds * 1000);
    let stopped: string | null = null;
    const watch = opts.stopWhen
      ? setInterval(() => {
          stopped = opts.stopWhen!();
          if (!stopped || !child.pid) return;
          clearInterval(watch);
          reaped = stopProcessGroup(child.pid);
        }, WATCH_MS)
      : undefined;
    // On exit, not close: a process left in the background can hold the output open, and close would wait for it.
    child.on("exit", () => {
      if (opts.reapLeftovers && child.pid) reaped = stopProcessGroup(child.pid);
    });
    child.on("close", async (code) => {
      clearTimeout(timer);
      clearInterval(watch);
      await reaped;
      resolve({ exitCode: code, timedOut, stopped, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
  });
}

type RunRequest = { attemptId: AttemptId; at: At; label?: string; page?: string; command: string; timeoutSeconds?: number; maxBytes?: number };

export class UncommittedChanges extends Error {}

export const runEvidence = (db: Db, boot: Bootstrap, req: RunRequest): Promise<EvidenceRun> => captureRun(db, boot, req);

async function captureRun(db: Db, boot: Bootstrap, req: RunRequest): Promise<EvidenceRun> {
  const attempt = getAttempt(db, req.attemptId);
  const unit = getUnit(db, attempt.unitId);
  if (attempt.role !== "worker" && attempt.role !== "judge") throw new Error(`attempt ${attempt.id} is not a worker or judge attempt`);
  if (attempt.state !== "queued" && attempt.state !== "running")
    throw new Error(`attempt ${attempt.id} is ${attempt.state}; evidence can only be captured while it runs`);
  if (!attempt.worktreePath) throw new Error(`attempt ${attempt.id} has no checkout`);
  if (req.at === "base" && attempt.role !== "judge") throw new Error("only the judge runs commands on the base");
  const cwd = req.at === "head" ? attempt.worktreePath : baseWorktree(attempt.worktreePath);
  const label = req.label ?? req.command.slice(0, 60);

  // A run proves what a command did on one commit. A worker's uncommitted work is never thrown away to make that true, so it
  // commits first; a judge's checkout is yagura's, so it is put back and the run flagged.
  const sha = (await headSha(cwd)) as Sha;
  const dirty = (await git(["status", "--porcelain"], { cwd })) !== "";
  if (dirty && attempt.role === "worker")
    throw new UncommittedChanges("commit your changes first: a recorded run proves what a command does on a commit, and your checkout has uncommitted changes");
  const tampered = dirty;
  if (tampered) await restorePristine(cwd, sha);

  const maxBytes = req.maxBytes ?? MAX_EVIDENCE_BYTES;
  const evidenceDir = mkdtempSync(join(boot.home, `${TMP_PREFIX}${process.pid}-`));
  try {
    const lease = activeLease(db, attempt.id);
    const started = Date.now();
    const result = await runShell(
      req.command,
      cwd,
      {
        ...process.env,
        ...unitEnv(db, getProject(db, unit.projectId).environmentId, builtBefore(db, unit)),
        ...(lease?.vars ?? {}),
        YAGURA_EVIDENCE: evidenceDir,
        YAGURA_AT: req.at,
        YAGURA_SHA: sha,
      },
      req.timeoutSeconds ?? 300,
      { reapLeftovers: attempt.role === "judge", stopWhen: () => overLimit(evidenceDir, maxBytes) },
    );
    const durationMs = Date.now() - started;
    // A run can pass the limit and end between two looks. Without an exit code it never counts as a pass.
    const stopped = result.stopped ?? overLimit(evidenceDir, maxBytes);
    const exitCode = stopped ? null : result.exitCode;
    const stderr = stopped ? Buffer.concat([result.stderr, Buffer.from(`\n${stopped}\n`)]) : result.stderr;
    if (attempt.role === "judge") await restorePristine(cwd, sha);

    return db.transaction(() => {
      const runId = Number(
        db
          .prepare(
            `INSERT INTO evidence_runs (attempt_id, at, sha, label, page, command, exit_code, timed_out, tampered, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(attempt.id, req.at, sha, label, req.page ?? null, req.command, exitCode, result.timedOut ? 1 : 0, tampered ? 1 : 0, durationMs, now())
          .lastInsertRowid,
      );
      const base = { projectId: unit.projectId, attemptId: attempt.id, evidenceRunId: runId };
      const stdoutId = putArtifact(db, boot, { ...base, kind: "stdout", label: `${label}@${req.at} stdout`, data: result.stdout });
      const stderrId = putArtifact(db, boot, { ...base, kind: "stderr", label: `${label}@${req.at} stderr`, data: stderr });
      for (const file of stopped ? [] : walk(evidenceDir))
        putArtifact(db, boot, { ...base, kind: "file", label: `${label}@${req.at} ${relative(evidenceDir, file)}`, data: readFileSync(file) });
      db.prepare("UPDATE evidence_runs SET stdout_artifact_id = ?, stderr_artifact_id = ? WHERE id = ?").run(stdoutId, stderrId, runId);
      recordEvent(
        db,
        "evidence.run",
        { projectId: unit.projectId, unitId: unit.id, attemptId: attempt.id },
        {
          run: runId,
          at: req.at,
          label,
          exit: exitCode,
          tampered,
        },
      );
      return getEvidenceRun(db, runId);
    })();
  } finally {
    await removeCheckout(evidenceDir);
  }
}

function toRun(r: Record<string, unknown>): EvidenceRun {
  return {
    id: r.id as number,
    attemptId: r.attempt_id as AttemptId,
    at: r.at as At,
    sha: r.sha as Sha,
    label: r.label as string,
    page: (r.page as string | null) ?? null,
    filesDeleted: (r.files_deleted as number | null) ?? 0,
    command: r.command as string,
    exitCode: (r.exit_code as number | null) ?? null,
    timedOut: r.timed_out === 1,
    tampered: r.tampered === 1,
    durationMs: r.duration_ms as number,
    stdoutArtifactId: (r.stdout_artifact_id as ArtifactId | null) ?? null,
    stderrArtifactId: (r.stderr_artifact_id as ArtifactId | null) ?? null,
  };
}

export function getEvidenceRun(db: Db, id: number): EvidenceRun {
  const r = db.prepare("SELECT * FROM evidence_runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`evidence run ${id} not found`);
  return toRun(r);
}

export function listEvidenceRuns(db: Db, attemptId: AttemptId): EvidenceRun[] {
  return (db.prepare("SELECT * FROM evidence_runs WHERE attempt_id = ? ORDER BY id").all(attemptId) as Record<string, unknown>[]).map(toRun);
}

export function readArtifact(db: Db, boot: Bootstrap, id: ArtifactId): Buffer {
  const r = db
    .prepare("SELECT a.sha256, u.project_id FROM artifacts a JOIN attempts t ON t.id = a.attempt_id JOIN units u ON u.id = t.unit_id WHERE a.id = ?")
    .get(id) as { sha256: string; project_id: ProjectId } | undefined;
  if (!r) throw new Error(`artifact ${id} not found`);
  return readFileSync(join(artifactsDir(boot, r.project_id), r.sha256));
}

export interface ArtifactInfo {
  id: ArtifactId;
  kind: string;
  name: string;
  bytes: number;
  contentType: string;
}

// Agent-written files are served only as types a browser will not run: images, and everything else as text or a download.
const INLINE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export function artifactContentType(name: string, data: Buffer): string {
  const inline = INLINE_TYPES[extname(name).toLowerCase()];
  if (inline) return inline;
  return data.subarray(0, 4096).includes(0) ? "application/octet-stream" : "text/plain; charset=utf-8";
}

export function runArtifacts(db: Db, boot: Bootstrap, runId: number): ArtifactInfo[] {
  const run = getEvidenceRun(db, runId);
  const prefix = `${run.label}@${run.at} `;
  const rows = db.prepare("SELECT id, kind, label, bytes FROM artifacts WHERE evidence_run_id = ? ORDER BY id").all(runId) as {
    id: ArtifactId;
    kind: string;
    label: string;
    bytes: number;
  }[];
  return rows.map((r) => {
    const name = r.kind === "file" && r.label.startsWith(prefix) ? r.label.slice(prefix.length) : r.kind;
    return { id: r.id, kind: r.kind, name, bytes: r.bytes, contentType: artifactContentType(name, readArtifact(db, boot, r.id)) };
  });
}

export function artifactName(db: Db, id: ArtifactId): string {
  const r = db
    .prepare("SELECT a.kind, a.label, e.label AS run_label, e.at FROM artifacts a LEFT JOIN evidence_runs e ON e.id = a.evidence_run_id WHERE a.id = ?")
    .get(id) as { kind: string; label: string; run_label: string | null; at: string | null } | undefined;
  if (!r) throw new Error(`artifact ${id} not found`);
  const prefix = r.run_label ? `${r.run_label}@${r.at} ` : "";
  return r.kind === "file" && prefix && r.label.startsWith(prefix) ? r.label.slice(prefix.length) : `${r.label.replace(/\W+/g, "-")}.txt`;
}
