import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { resolveSetting, type Bootstrap } from "./config.js";
import { TERMINAL_STATES, type ProjectId } from "./domain.js";
import { artifactsDir, DEPENDENCY_DIRS } from "./evidence.js";
import type { Db } from "./store.js";

// Rebuilt from source by a build. They can also hold a screenshot a check wrote there, so pictures in them stay.
const OUTPUT_DIRS = new Set(["target", "build", "bin", "out", "dist", "obj"]);
const PICTURE = /\.(png|jpe?g|gif|webp|svg)$/i;
const BATCH = 500;
const DAY_MS = 24 * 3_600_000;

export function isBuildLeftover(path: string): boolean {
  const dirs = path.split("/").slice(0, -1);
  return dirs.some((d) => DEPENDENCY_DIRS.has(d)) || (!PICTURE.test(path) && dirs.some((d) => OUTPUT_DIRS.has(d)));
}

const FINISHED = `u.state IN (${[...TERMINAL_STATES].map((s) => `'${s}'`).join(", ")})`;
const FROM = "FROM artifacts a JOIN attempts t ON t.id = a.attempt_id JOIN units u ON u.id = t.unit_id";
const FILES = `${FROM} JOIN evidence_runs r ON r.id = a.evidence_run_id WHERE a.kind = 'file' AND ${FINISHED}`;
const MAYBE_LEFTOVER = [...DEPENDENCY_DIRS, ...OUTPUT_DIRS].map((d) => `instr(a.label, '${d}/') > 0`).join(" OR ");

interface Row {
  id: number;
  sha256: string;
  project: ProjectId;
  run: number;
  path: string;
}

export interface Pruned {
  files: number;
  bytes: number;
}

// The rows and the content go inside one write lock: a run storing the same content at that moment waits, then finds the file missing and writes it again.
function remove(db: Db, boot: Bootstrap, rows: Row[]): Pruned {
  return db
    .transaction(() => {
      let bytes = 0;
      const del = db.prepare("DELETE FROM artifacts WHERE id = ?");
      const count = db.prepare("UPDATE evidence_runs SET files_deleted = files_deleted + 1 WHERE id = ?");
      for (const r of rows) {
        del.run(r.id);
        count.run(r.run);
      }
      const used = db.prepare(`SELECT 1 ${FROM} WHERE a.sha256 = ? AND u.project_id = ? LIMIT 1`);
      for (const r of new Map(rows.map((r) => [`${r.project}/${r.sha256}`, r])).values()) {
        if (used.get(r.sha256, r.project)) continue;
        const path = join(artifactsDir(boot, r.project), r.sha256);
        bytes += statSync(path, { throwIfNoEntry: false })?.size ?? 0;
        rmSync(path, { force: true });
      }
      return { files: rows.length, bytes };
    })
    .immediate();
}

async function removeAll(
  db: Db,
  boot: Bootstrap,
  where: string,
  params: unknown[],
  keep: (r: Row) => boolean,
  until: number,
): Promise<Pruned & { more: boolean }> {
  const next = db.prepare(
    `SELECT a.id, a.sha256, u.project_id AS project, r.id AS run, substr(a.label, length(r.label) + length(r.at) + 3) AS path
     ${FILES} AND a.id > ? AND (${where}) ORDER BY a.id LIMIT ${BATCH}`,
  );
  const total = { files: 0, bytes: 0, more: false };
  for (let after = 0; ; await breathe()) {
    const rows = next.all(after, ...params) as Row[];
    if (!rows.length) return total;
    if (Date.now() > until) return { ...total, more: true };
    after = rows.at(-1)!.id;
    const gone = rows.filter((r) => !keep(r));
    if (!gone.length) continue;
    const { files, bytes } = remove(db, boot, gone);
    total.files += files;
    total.bytes += bytes;
  }
}

// What goes by itself once a unit is merged or dropped: dependency and build folders at once, everything else after evidence.keep_days.
export async function pruneEvidence(db: Db, boot: Bootstrap, opts: { now?: number; budgetMs?: number } = {}): Promise<Pruned & { more: boolean }> {
  const until = Date.now() + (opts.budgetMs ?? Infinity);
  const total = await removeAll(db, boot, MAYBE_LEFTOVER, [], (r) => !isBuildLeftover(r.path), until);
  if (total.more) return total;
  const cutoff = new Map<ProjectId, string>();
  for (const { id } of db.prepare("SELECT id FROM projects").all() as { id: ProjectId }[]) {
    const days = resolveSetting(db, "evidence.keep_days", { projectId: id }).value;
    if (days !== null) cutoff.set(id, new Date((opts.now ?? Date.now()) - days * DAY_MS).toISOString());
  }
  if (!cutoff.size) return total;
  const finished = db
    .prepare(
      `SELECT u.id, u.project_id AS project, max(e.ts) AS at FROM units u JOIN events e ON e.unit_id = u.id AND e.type = 'unit.state' WHERE ${FINISHED} GROUP BY u.id`,
    )
    .all() as { id: number; project: ProjectId; at: string }[];
  const due = finished.filter((u) => u.at < (cutoff.get(u.project) ?? "")).map((u) => u.id);
  if (!due.length) return total;
  const old = await removeAll(db, boot, "u.id IN (SELECT value FROM json_each(?))", [JSON.stringify(due)], () => false, until);
  return { files: total.files + old.files, bytes: total.bytes + old.bytes, more: old.more };
}

export const clearFinishedEvidence = async (db: Db, boot: Bootstrap): Promise<Pruned> => {
  const { files, bytes } = await removeAll(db, boot, "1", [], () => false, Infinity);
  return { files, bytes };
};

export interface EvidenceUsage {
  bytes: number;
  finished: { bytes: number; files: number; units: number };
}

// Content is stored once per project however many runs saved it, and what an open unit also saved is not freed.
export function evidenceUsage(db: Db): EvidenceUsage {
  const r = db
    .prepare(
      `SELECT coalesce(sum(bytes), 0) AS bytes, coalesce(sum(CASE WHEN held = 0 THEN bytes END), 0) AS freed FROM (
         SELECT max(a.bytes) AS bytes, max(CASE WHEN a.kind = 'file' AND ${FINISHED} THEN 0 ELSE 1 END) AS held ${FROM} GROUP BY u.project_id, a.sha256)`,
    )
    .get() as { bytes: number; freed: number };
  const f = db.prepare(`SELECT count(*) AS files, count(DISTINCT u.id) AS units ${FILES}`).get() as { files: number; units: number };
  return { bytes: r.bytes, finished: { bytes: r.freed, ...f } };
}
