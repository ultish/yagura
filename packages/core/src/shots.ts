import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Bootstrap } from "./config.js";
import type { ArtifactId, AttemptId, ProjectId, Unit, UnitId } from "./domain.js";
import { artifactsDir } from "./evidence.js";
import type { ShotDiff, ShotPair } from "./shot-diff.js";
import type { Db } from "./store.js";

// Percent of a picture: above the first it clearly changed, above the second it changed slightly.
const CLEAR = 1;
const SLIGHT = 0.1;
// What is shown above the change, so it is seen in its place.
const CONTEXT_PX = 60;

export type ShotChange = "new" | "changed" | "slight" | "same" | "comparing";

export interface Shot {
  name: string;
  subject: string;
  variant: string;
  change: ShotChange;
  // Null when the pictures cannot be compared, or there is no earlier one.
  percent: number | null;
  // Where to look, as a share of the picture's width.
  top: number;
  after: ArtifactId;
  before: ArtifactId | null;
  runId: number;
  attemptId: AttemptId;
}

export interface UnitShots {
  shots: Shot[];
  comparing: number;
}

interface Picture {
  id: ArtifactId;
  project: ProjectId;
  sha: string;
  run: number;
  attempt: AttemptId;
  at: "base" | "head";
  path: string;
}

const PICTURES = `SELECT a.id, u.project_id AS project, a.sha256 AS sha, r.id AS run, t.id AS attempt, r.at, substr(a.label, length(r.label) + length(r.at) + 3) AS path
  FROM units u JOIN attempts t ON t.unit_id = u.id JOIN artifacts a ON a.attempt_id = t.id JOIN evidence_runs r ON r.id = a.evidence_run_id
  WHERE u.id = ? AND a.kind = 'file' AND r.tampered = 0
    AND (a.label LIKE '%.png' OR a.label LIKE '%.jpg' OR a.label LIKE '%.jpeg' OR a.label LIKE '%.webp') ORDER BY a.id`;

// The same screen is saved under different folders by different runs, so its file name says which it is, unless one run used the name twice.
function latest(pictures: Picture[]): Map<string, Picture> {
  const uses = new Map<string, number>();
  const file = (p: Picture) => p.path.split("/").at(-1)!;
  for (const p of pictures) uses.set(`${p.run}/${file(p)}`, (uses.get(`${p.run}/${file(p)}`) ?? 0) + 1);
  return new Map(pictures.map((p) => [uses.get(`${p.run}/${file(p)}`) === 1 ? file(p) : p.path, p]));
}

const picturesOf = (db: Db, unit: UnitId) => db.prepare(PICTURES).all(unit) as Picture[];

// Before: the unit's own run on the base, or else the newest picture of that name from a unit merged ahead of this one in the same repo.
function earlier(db: Db, unit: Unit, own: Picture[], names: Set<string>): Map<string, Picture> {
  const found = latest(own.filter((p) => p.at === "base"));
  const missing = new Set([...names].filter((n) => !found.has(n)));
  const merged = db
    .prepare(
      `SELECT u.id, max(e.id) AS at FROM units u JOIN events e ON e.unit_id = u.id AND e.type = 'unit.state'
       WHERE u.repo_id = ? AND u.state = 'merged' GROUP BY u.id ORDER BY at DESC`,
    )
    .all(unit.repoId) as { id: UnitId; at: number }[];
  const self = merged.findIndex((m) => m.id === unit.id);
  for (const m of merged.slice(self + 1)) {
    if (!missing.size) break;
    for (const [name, p] of latest(picturesOf(db, m.id).filter((p) => p.at === "head"))) if (missing.delete(name)) found.set(name, p);
  }
  return found;
}

const SIZE_WORD = /^(\d{3,4}(px)?|\d+x\d+)$/;

// Splits each name into what is pictured and which version of it. `slider-dark-390` and `slider-light-390` are two versions of the slider: a word is a
// version when it swaps for a few others across more subjects than there are of those others.
export function nameShots(names: string[]): Map<string, { subject: string; variant: string }> {
  const words = new Map(
    names.map((n) => [
      n,
      n
        .replace(/\.[^.]+$/, "")
        .split(/[-_\s/]+/)
        .filter(Boolean),
    ]),
  );
  const slots = new Map<string, Set<string>>();
  const slot = (w: string[], i: number) =>
    w
      .filter((x) => !SIZE_WORD.test(x))
      .map((x) => (x === w[i] ? "*" : x))
      .join("-");
  for (const w of words.values())
    w.forEach((x, i) => {
      if (SIZE_WORD.test(x)) return;
      const key = slot(w, i);
      slots.set(key, (slots.get(key) ?? new Set()).add(x));
    });
  const seen = new Map<string, { subjects: Set<string>; others: number }>();
  for (const w of words.values())
    w.forEach((x, i) => {
      const alternatives = SIZE_WORD.test(x) ? 0 : slots.get(slot(w, i))!.size;
      if (alternatives < 2) return;
      const s = seen.get(x) ?? { subjects: new Set<string>(), others: 0 };
      s.subjects.add(slot(w, i));
      s.others = Math.max(s.others, alternatives);
      seen.set(x, s);
    });
  const version = (x: string) => SIZE_WORD.test(x) || (seen.has(x) && seen.get(x)!.others < seen.get(x)!.subjects.size);
  // A word nearly every picture carries, such as the project's name, tells nothing apart.
  const everywhere = (x: string) => names.length > 1 && [...words.values()].filter((w) => w.includes(x)).length >= 0.8 * names.length;
  return new Map(
    [...words].map(([name, w]) => {
      const kept = w.filter((x) => !version(x));
      const telling = kept.filter((x) => !everywhere(x));
      const subject = (telling.length ? telling : kept.length ? kept : w).join(" ");
      return [
        name,
        {
          subject,
          variant: w
            .filter(version)
            .map((x) => (/^\d{3,4}$/.test(x) ? `${x}px` : x))
            .join(", "),
        },
      ];
    }),
  );
}

const ORDER: Record<ShotChange, number> = { new: 0, changed: 0, comparing: 1, slight: 2, same: 3 };

function plan(db: Db, unit: Unit): { shots: Shot[]; pairs: { before: Picture; after: Picture }[] } {
  const own = picturesOf(db, unit.id);
  const now = latest(own.filter((p) => p.at === "head"));
  if (!now.size) return { shots: [], pairs: [] };
  const before = earlier(db, unit, own, new Set(now.keys()));
  const names = nameShots([...now.keys()]);
  const known = db.prepare("SELECT percent, top, width FROM shot_diffs WHERE before_sha = ? AND after_sha = ?");
  const pairs = new Map<string, { before: Picture; after: Picture }>();
  const shots = [...now].map(([name, p]): Shot => {
    const was = before.get(name) ?? null;
    const shot = { name, ...names.get(name)!, percent: null, top: 0, after: p.id, before: was?.id ?? null, runId: p.run, attemptId: p.attempt };
    if (!was) return { ...shot, change: "new" };
    if (was.sha === p.sha) return { ...shot, change: "same", percent: 0 };
    const d = known.get(was.sha, p.sha) as ShotDiff | undefined;
    if (!d) {
      pairs.set(`${was.sha}/${p.sha}`, { before: was, after: p });
      return { ...shot, change: "comparing" };
    }
    const top = d.width ? Math.max(0, d.top - CONTEXT_PX) / d.width : 0;
    const change = d.percent === null || d.percent > CLEAR ? "changed" : d.percent > SLIGHT ? "slight" : "same";
    return { ...shot, change, percent: d.percent, top };
  });
  // A screen nobody had a picture of comes ahead of any change; one that could not be compared comes last of those that changed.
  const weight = (s: Shot) => (s.change === "new" ? 101 : (s.percent ?? CLEAR));
  shots.sort((a, b) => ORDER[a.change] - ORDER[b.change] || weight(b) - weight(a) || a.name.localeCompare(b.name));
  return { shots, pairs: [...pairs.values()] };
}

const running = new Map<string, Promise<void>>();

function compareInThread(pairs: ShotPair[], each: (index: number, diff: ShotDiff) => void): Promise<void> {
  const file = new URL(import.meta.url.endsWith(".ts") ? "./shot-diff.ts" : "./shot-diff.js", import.meta.url);
  return new Promise((resolve, reject) => {
    const worker = new Worker(file, { workerData: { yaguraShots: pairs } });
    worker.unref();
    worker.on("message", (m: { index: number; diff: ShotDiff }) => {
      try {
        each(m.index, m.diff);
      } catch (e) {
        void worker.terminate();
        reject(e);
      }
    });
    worker.on("error", reject);
    worker.on("exit", () => resolve());
  });
}

// Compares what has not been compared yet, one unit at a time, away from the daemon's thread. Resolves when this unit's pictures are done.
export function compareUnitShots(db: Db, boot: Bootstrap, unit: Unit): Promise<void> {
  const before = running.get(boot.home) ?? Promise.resolve();
  const { pairs } = plan(db, unit);
  if (!pairs.length) return Promise.resolve();
  const path = (p: Picture) => join(artifactsDir(boot, p.project), p.sha);
  const store = db.prepare("INSERT OR REPLACE INTO shot_diffs (before_sha, after_sha, percent, top, width) VALUES (?, ?, ?, ?, ?)");
  const job = before.then(() =>
    compareInThread(
      pairs.map((p) => ({ before: path(p.before), after: path(p.after) })),
      (i, d) => store.run(pairs[i]!.before.sha, pairs[i]!.after.sha, d.percent, d.top, d.width),
    ),
  );
  const settled = job.catch(() => undefined).finally(() => running.get(boot.home) === settled && running.delete(boot.home));
  running.set(boot.home, settled);
  return job;
}

export function unitShots(db: Db, boot: Bootstrap, unit: Unit): UnitShots {
  const { shots, pairs } = plan(db, unit);
  if (pairs.length && !running.has(boot.home)) compareUnitShots(db, boot, unit).catch(() => undefined);
  return { shots, comparing: shots.filter((s) => s.change === "comparing").length };
}
