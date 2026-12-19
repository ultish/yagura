import { TITLE_MAX, titleFromGoal } from "./title.js";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Database, isBusy } from "./sqlite.js";
import { canTransition, emptyAnswers, IllegalTransition, type Answers, type Role, type ScopeState } from "./domain.js";
import { LATEST_VERSION, MIGRATIONS } from "./migrations.js";
import { repoPath } from "./paths.js";
import type {
  Attempt,
  AttemptId,
  Environment,
  EnvironmentId,
  Provider,
  IsoTime,
  Project,
  ProjectRepo,
  ProjectId,
  Repo,
  RepoId,
  Unit,
  UnitProof,
  UnitId,
  UnitState,
  UnitType,
  Forge,
} from "./domain.js";

export type Db = Database;

export const now = () => new Date().toISOString() as IsoTime;

export const BUSY_TIMEOUT_MS = 30_000;
const BUSY_RETRIES = 4;
const BUSY_RETRY_MS = 100;
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function openStore(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Several processes write to this file (the daemon, the CLI, the evidence CLI an agent calls). SQLite makes a blocked writer
  // wait this long before it gives up with SQLITE_BUSY ("database is locked").
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  // A deferred transaction that reads and then writes fails at once, without waiting, when another process commits in between,
  // so every transaction takes the write lock first. If that still comes back busy after the wait above, it is retried with a
  // growing pause before the error is allowed through; a transaction's function must therefore only touch the database
  // (or do idempotent work), since a busy commit runs it again.
  const deferred = db.transaction.bind(db);
  db.transaction = ((fn: (...args: never[]) => unknown) => {
    const t = deferred(fn);
    const run = (...args: never[]) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return t.immediate(...args);
        } catch (e) {
          if (!isBusy(e) || db.inTransaction || attempt >= BUSY_RETRIES) throw e;
          sleep(BUSY_RETRY_MS * 2 ** attempt);
        }
      }
    };
    return Object.assign(run, { deferred: t.deferred, immediate: t.immediate, exclusive: t.exclusive });
  }) as typeof db.transaction;
  const initialized = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get();
  if (!initialized) db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  migrate(db);
  return db;
}

export function schemaVersion(db: Db): number {
  return (db.prepare("SELECT version FROM schema_version").get() as { version: number }).version;
}

function migrate(db: Db): void {
  const found = schemaVersion(db);
  if (found > LATEST_VERSION)
    throw new Error(
      `this home's database is at version ${found}, but this yagura only knows up to ${LATEST_VERSION}: it was made by a different build (a home from before the core-loop redesign is not compatible). Start with a new YAGURA_HOME and bring settings, repos, environments, templates, and threads across with: yagura import <old home>`,
    );
  for (const m of MIGRATIONS) {
    if (m.version <= schemaVersion(db)) continue;
    if (m.rebuild) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        if (m.sql) db.exec(m.sql);
        if (m.rebuild) {
          m.rebuild(db);
          const broken = db.pragma("foreign_key_check") as unknown[];
          if (broken.length) throw new Error(`migration ${m.version} broke ${broken.length} foreign key(s)`);
        }
        db.prepare("UPDATE schema_version SET version = ?").run(m.version);
      })();
    } finally {
      if (m.rebuild) db.pragma("foreign_keys = ON");
    }
  }
}

export function recordEvent(
  db: Db,
  type: string,
  refs: { projectId?: ProjectId | null; unitId?: UnitId | null; attemptId?: AttemptId | null },
  data: Record<string, unknown> = {},
): void {
  db.prepare("INSERT INTO events (ts, type, project_id, unit_id, attempt_id, data_json) VALUES (?, ?, ?, ?, ?, ?)").run(
    now(),
    type,
    refs.projectId ?? null,
    refs.unitId ?? null,
    refs.attemptId ?? null,
    JSON.stringify(data),
  );
}

export function transitionUnit(db: Db, unitId: UnitId, to: UnitState, data: Record<string, unknown> = {}): void {
  db.transaction(() => {
    const row = db.prepare("SELECT state, project_id FROM units WHERE id = ?").get(unitId) as { state: UnitState; project_id: ProjectId } | undefined;
    if (!row) throw new Error(`unit ${unitId} not found`);
    if (!canTransition(row.state, to)) throw new IllegalTransition(unitId, row.state, to);
    db.prepare("UPDATE units SET state = ?, updated_at = ? WHERE id = ?").run(to, now(), unitId);
    recordEvent(db, "unit.state", { projectId: row.project_id, unitId }, { from: row.state, to, ...data });
    // A merge question is about the head that was ready; once the unit leaves ready it no longer has an answer. A lead's question to the
    // developer is about being stuck: a retry or a new decision moves the unit on, and an open question would block its merge unseen.
    if (row.state === "ready") cancelOpenGates(db, unitId, ["land"], `the unit went ${to}`);
    if (row.state === "stuck") cancelOpenGates(db, unitId, ["lead"], `the unit went ${to}`);
  })();
}

export function cancelOpenGates(db: Db, unitId: UnitId, kinds: string[] | "all", reason: string): void {
  const open = db.prepare("SELECT id, project_id, kind FROM gates WHERE unit_id = ? AND state = 'open'").all(unitId) as {
    id: number;
    project_id: ProjectId;
    kind: string;
  }[];
  for (const g of open.filter((g) => kinds === "all" || kinds.includes(g.kind))) {
    db.prepare("UPDATE gates SET state = 'cancelled', resolved_at = ? WHERE id = ?").run(now(), g.id);
    recordEvent(db, "gate.cancelled", { projectId: g.project_id, unitId }, { gate: g.id, kind: g.kind, reason });
    withdrawScopeChange(db, g.id);
  }
}

// The developer agreed to narrow the unit and the planner has not yet covered what was cut: nothing runs on it meanwhile.
export function scopePending(db: Db, unitId: UnitId): boolean {
  return !!db.prepare("SELECT 1 FROM scope_changes WHERE unit_id = ? AND state = 'agreed'").get(unitId);
}

export interface ScopeChange {
  id: number;
  projectId: ProjectId;
  unitId: UnitId;
  gateId: number | null;
  reason: string;
  old: string[];
  // Each outcome the unit keeps: where it stood in the old acceptance, and the words it has now.
  next: { from: number; text: string }[];
  dropped: { n: number; outcome: string }[];
  state: ScopeState;
  coverage: { outcome: number; by: string; why: string }[] | null;
  createdAt: IsoTime;
  resolvedAt: IsoTime | null;
}

function toScopeChange(r: Record<string, unknown>): ScopeChange {
  return {
    id: r.id as number,
    projectId: r.project_id as ProjectId,
    unitId: r.unit_id as UnitId,
    gateId: (r.gate_id as number | null) ?? null,
    reason: r.reason as string,
    old: JSON.parse(r.old_json as string),
    next: JSON.parse(r.new_json as string),
    dropped: JSON.parse(r.dropped_json as string),
    state: r.state as ScopeState,
    coverage: r.coverage_json ? JSON.parse(r.coverage_json as string) : null,
    createdAt: r.created_at as IsoTime,
    resolvedAt: (r.resolved_at as IsoTime | null) ?? null,
  };
}

export function addScopeChange(
  db: Db,
  c: { projectId: ProjectId; unitId: UnitId; gateId: number; reason: string; old: string[]; next: ScopeChange["next"]; dropped: ScopeChange["dropped"] },
): ScopeChange {
  const id = Number(
    db
      .prepare("INSERT INTO scope_changes (project_id, unit_id, gate_id, reason, old_json, new_json, dropped_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.projectId, c.unitId, c.gateId, c.reason, JSON.stringify(c.old), JSON.stringify(c.next), JSON.stringify(c.dropped), now()).lastInsertRowid,
  );
  recordEvent(db, "scope.proposed", { projectId: c.projectId, unitId: c.unitId }, { change: id, gate: c.gateId, reason: c.reason });
  return getScopeChange(db, id);
}

export function getScopeChange(db: Db, id: number): ScopeChange {
  const row = db.prepare("SELECT * FROM scope_changes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`scope change ${id} not found`);
  return toScopeChange(row);
}

export function scopeChangeOfGate(db: Db, gateId: number): ScopeChange | null {
  const row = db.prepare("SELECT * FROM scope_changes WHERE gate_id = ?").get(gateId) as Record<string, unknown> | undefined;
  return row ? toScopeChange(row) : null;
}

export function listScopeChanges(db: Db, f: { projectId?: ProjectId; unitId?: UnitId; state?: ScopeState }): ScopeChange[] {
  const rows = db
    .prepare("SELECT * FROM scope_changes WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR unit_id = ?) AND (? IS NULL OR state = ?) ORDER BY id")
    .all(f.projectId ?? null, f.projectId ?? null, f.unitId ?? null, f.unitId ?? null, f.state ?? null, f.state ?? null) as Record<string, unknown>[];
  return rows.map(toScopeChange);
}

export function setScopeState(db: Db, id: number, state: ScopeState, coverage?: ScopeChange["coverage"]): void {
  db.prepare("UPDATE scope_changes SET state = ?, coverage_json = COALESCE(?, coverage_json), resolved_at = ? WHERE id = ?").run(
    state,
    coverage ? JSON.stringify(coverage) : null,
    state === "proposed" || state === "agreed" ? null : now(),
    id,
  );
}

function withdrawScopeChange(db: Db, gateId: number): void {
  const change = scopeChangeOfGate(db, gateId);
  if (change?.state !== "proposed") return;
  setScopeState(db, change.id, "withdrawn");
  recordEvent(db, "scope.withdrawn", { projectId: change.projectId, unitId: change.unitId }, { change: change.id });
}

// The developer's answer to a proposal: agreeing writes the narrower acceptance onto the unit, and nothing else moves until the
// planner has given every dropped outcome an owner; refusing leaves the unit as it was.
function answerScopeChange(db: Db, change: ScopeChange, agree: boolean): void {
  const ref = { projectId: change.projectId, unitId: change.unitId };
  if (!agree) {
    setScopeState(db, change.id, "refused");
    recordEvent(db, "scope.refused", ref, { change: change.id });
    return;
  }
  const unit = getUnit(db, change.unitId);
  const before = unit.acceptance;
  amendUnit(db, unit.id, { acceptance: change.next.map((k) => k.text), proof: change.next.map((k) => unit.proof[k.from - 1] ?? null) });
  setScopeState(db, change.id, "agreed");
  recordEvent(db, "unit.rescoped", ref, {
    change: change.id,
    from: before,
    to: change.next.map((k) => k.text),
    dropped: change.dropped,
    approvedBy: "developer",
  });
  // Rewording drops nothing, so there is nothing for the planner to give an owner.
  if (!change.dropped.length) {
    setScopeState(db, change.id, "applied");
    recordEvent(db, "scope.applied", ref, { change: change.id, covers: [] });
    sendOn(db, change);
    return;
  }
  recordEvent(db, "scope.agreed", ref, { change: change.id });
}

// A stuck unit whose scope is settled goes to the judge when it has work to judge, and back to its lead when it has none.
export function sendOn(db: Db, change: ScopeChange): void {
  const unit = getUnit(db, change.unitId);
  if (unit.state !== "stuck") return;
  const judgeable = listAttempts(db, unit.id).some((a) => a.role === "worker" && a.handoffStatus === "done" && a.headSha);
  if (judgeable)
    transitionUnit(db, unit.id, "judging", {
      reason: "the developer narrowed the scope and nothing it cut is left without an owner; the judge checks the new acceptance",
      by: "scope",
    });
  else
    recordEvent(
      db,
      "lead.wake",
      { projectId: unit.projectId, unitId: unit.id },
      { note: "The developer agreed to the narrower scope. Decide what the unit does next." },
    );
}

// The move that put the unit in its current state, with the data it carried (a worker round, a reason).
export function lastTransition(db: Db, unitId: UnitId): { ts: IsoTime; data: Record<string, unknown> } | null {
  const r = db.prepare("SELECT ts, data_json FROM events WHERE unit_id = ? AND type = 'unit.state' ORDER BY id DESC LIMIT 1").get(unitId) as
    { ts: IsoTime; data_json: string } | undefined;
  return r ? { ts: r.ts, data: JSON.parse(r.data_json) as Record<string, unknown> } : null;
}

export function addRepo(db: Db, r: { id: string; url: string; defaultBranch: string; forge?: Forge; pushConfirmed?: boolean }): Repo {
  db.prepare("INSERT INTO repos (id, url, default_branch, forge, push_confirmed, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    r.id,
    r.url,
    r.defaultBranch,
    r.forge ?? "none",
    r.pushConfirmed ? 1 : 0,
    repoPath(r.id),
    now(),
  );
  return getRepo(db, r.id as RepoId);
}

export function listRepos(db: Db): Repo[] {
  return (db.prepare("SELECT id FROM repos ORDER BY created_at, id").all() as { id: RepoId }[]).map((r) => getRepo(db, r.id));
}

export function getRepo(db: Db, id: RepoId): Repo {
  const r = db.prepare("SELECT * FROM repos WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`repo ${id} not found`);
  return {
    id: r.id as RepoId,
    url: r.url as string,
    defaultBranch: r.default_branch as string,
    forge: r.forge as Forge,
    path: r.path as string,
    pushConfirmed: r.push_confirmed === 1,
    createdAt: r.created_at as IsoTime,
  };
}

export function checkProjectAfter(db: Db, id: string, after: ProjectId): void {
  if (getProject(db, after).standing)
    throw new Error(
      `${id}: after ${after}, a standing project, which never closes by itself, so ${id} could wait forever; drop it and put after on the unit that needs the work instead, naming the unit (${after}/U3)`,
    );
}

export function addProject(
  db: Db,
  p: {
    id: string;
    name: string;
    goal: string;
    predicate: string;
    repos: RepoId[];
    refs?: string[];
    after?: ProjectId[];
    phaseGate?: boolean;
    standing?: boolean;
    mergePolicy?: Project["mergePolicy"];
    land?: Project["land"];
    environmentId?: EnvironmentId | null;
  },
): Project {
  db.transaction(() => {
    for (const dep of p.after ?? []) checkProjectAfter(db, p.id, dep);
    if (p.environmentId) getEnvironment(db, p.environmentId);
    db.prepare(
      `INSERT INTO projects (id, name, goal, predicate, state, refs_json, after_json, phase_gate, standing, merge_policy, land, environment_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.id,
      p.name,
      p.goal,
      p.predicate,
      p.after?.length ? "framing" : "active",
      JSON.stringify(p.refs ?? []),
      JSON.stringify(p.after ?? []),
      p.phaseGate ? 1 : 0,
      p.standing ? 1 : 0,
      p.mergePolicy ?? "human",
      p.land ?? null,
      p.environmentId ?? null,
      now(),
    );
    for (const repo of p.repos) db.prepare("INSERT INTO project_repos (project_id, repo_id) VALUES (?, ?)").run(p.id, repo);
    recordEvent(db, "project.created", { projectId: p.id as ProjectId });
  })();
  return getProject(db, p.id as ProjectId);
}

export function getProject(db: Db, id: ProjectId): Project {
  const r = db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`project ${id} not found`);
  return {
    id: r.id as ProjectId,
    name: r.name as string,
    goal: r.goal as string,
    predicate: r.predicate as string,
    environmentId: (r.environment_id as Project["environmentId"]) ?? null,
    state: r.state as Project["state"],
    mergePolicy: r.merge_policy as Project["mergePolicy"],
    land: (r.land as Project["land"] | null) ?? null,
    andonReason: (r.andon_reason as string | null) ?? null,
    refs: JSON.parse((r.refs_json as string | undefined) ?? "[]"),
    after: JSON.parse((r.after_json as string | undefined) ?? "[]"),
    phaseGate: r.phase_gate === 1,
    standing: r.standing === 1,
    createdAt: r.created_at as IsoTime,
    closedAt: (r.closed_at as IsoTime | null) ?? null,
  };
}

export interface NewUnit {
  projectId: ProjectId;
  type: UnitType;
  repoId: RepoId | null;
  base?: string | null;
  title?: string;
  goal: string;
  acceptance: string[];
  proof?: (UnitProof | null)[];
  context?: string[];
  after?: UnitId[];
  refs?: string[];
  playbook?: string | null;
  tag?: string | null;
  scaffold?: boolean;
  timeboxSeconds: number;
  maxAttempts: number;
}

// A tag name git accepts and no one could mistake for an option or a path: letters, digits, dot, dash, underscore, slash.
export const TAG_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,98}$/;

export function checkTagName(tag: string): string {
  if (!TAG_NAME.test(tag) || tag.includes("..") || tag.endsWith("/") || tag.endsWith(".lock") || tag.includes("//"))
    throw new Error(`"${tag}" is not a tag name yagura will push: use letters, digits, ., -, _ and /, for example v1.2.0`);
  return tag;
}

function alignedProof(acceptance: string[], proof: (UnitProof | null)[] | undefined): (UnitProof | null)[] {
  if (proof === undefined) return acceptance.map(() => null);
  if (proof.length !== acceptance.length) throw new Error(`proof has ${proof.length} entries for ${acceptance.length} acceptance lines`);
  return proof;
}

export function addUnit(db: Db, u: NewUnit): Unit {
  const proof = alignedProof(u.acceptance, u.proof);
  const id = db.transaction(() => {
    const seq = (db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM units WHERE project_id = ?").get(u.projectId) as { next: number }).next;
    const t = now();
    const result = db
      .prepare(
        `INSERT INTO units (project_id, seq, type, repo_id, base, title, goal, acceptance_json, proof_json, context_json, playbook, tag, scaffold, timebox_seconds, max_attempts, refs_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.projectId,
        seq,
        u.type,
        u.repoId,
        u.base ?? null,
        u.title?.trim() || titleFromGoal(u.goal),
        u.goal,
        JSON.stringify(u.acceptance),
        JSON.stringify(proof),
        JSON.stringify(u.context ?? []),
        u.playbook ?? null,
        u.tag ? checkTagName(u.tag) : null,
        u.scaffold ? 1 : 0,
        u.timeboxSeconds,
        u.maxAttempts,
        JSON.stringify(u.refs ?? []),
        t,
        t,
      );
    const unitId = Number(result.lastInsertRowid) as UnitId;
    for (const dep of new Set(u.after ?? [])) addDep(db, { unitId, dependsOn: dep });
    recordEvent(db, "unit.created", { projectId: u.projectId, unitId }, { seq, type: u.type });
    return unitId;
  })();
  return getUnit(db, id);
}

function parseProof(r: Record<string, unknown>): (UnitProof | null)[] {
  const acceptance = JSON.parse(r.acceptance_json as string) as string[];
  const proof = JSON.parse((r.proof_json as string | undefined) ?? "[]") as (UnitProof | null)[];
  return proof.length === acceptance.length ? proof : acceptance.map(() => null);
}

function toUnit(r: Record<string, unknown>, after: UnitId[]): Unit {
  return {
    id: r.id as UnitId,
    projectId: r.project_id as ProjectId,
    seq: r.seq as number,
    type: r.type as UnitType,
    state: r.state as UnitState,
    repoId: (r.repo_id as RepoId | null) ?? null,
    base: (r.base as string | null) ?? null,
    title: r.title as string,
    goal: r.goal as string,
    acceptance: JSON.parse(r.acceptance_json as string),
    proof: parseProof(r),
    context: JSON.parse(r.context_json as string),
    after,
    refs: JSON.parse(r.refs_json as string),
    notes: JSON.parse(r.notes_json as string),
    branch: (r.branch as string | null) ?? null,
    approvedSha: (r.approved_sha as Unit["approvedSha"]) ?? null,
    mergedSha: (r.merged_sha as Unit["mergedSha"]) ?? null,
    playbook: (r.playbook as string | null) ?? null,
    tag: (r.tag as string | null) ?? null,
    tagPushedAt: (r.tag_pushed_at as IsoTime | null) ?? null,
    scaffold: r.scaffold === 1,
    timeboxSeconds: r.timebox_seconds as number,
    maxAttempts: r.max_attempts as number,
    createdByDrainId: (r.created_by_drain_id as Unit["createdByDrainId"]) ?? null,
    originProposalId: (r.origin_proposal_id as number | null) ?? null,
    runNext: (r.run_next as number | null) ?? null,
    heldAt: (r.held_at as IsoTime | null) ?? null,
    holdReason: (r.hold_reason as string | null) ?? null,
    autoMergeAt: (r.auto_merge_at as IsoTime | null) ?? null,
    autoMergeWaiting: (r.auto_merge_waiting as string | null) ?? null,
    createdAt: r.created_at as IsoTime,
    updatedAt: r.updated_at as IsoTime,
  };
}

export function getUnit(db: Db, id: UnitId): Unit {
  const r = db.prepare("SELECT * FROM units WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`unit ${id} not found`);
  const after = (db.prepare("SELECT depends_on FROM unit_deps WHERE unit_id = ? ORDER BY depends_on").all(id) as { depends_on: UnitId }[]).map(
    (d) => d.depends_on,
  );
  return toUnit(r, after);
}

export function getUnitBySeq(db: Db, projectId: ProjectId, seq: number): Unit {
  const r = db.prepare("SELECT id FROM units WHERE project_id = ? AND seq = ?").get(projectId, seq) as { id: UnitId } | undefined;
  if (!r) throw new Error(`unit ${projectId}/U${seq} not found`);
  return getUnit(db, r.id);
}

// How a unit is named from inside a project: U3 for its own, project/U3 for another's.
export const unitName = (unit: Pick<Unit, "projectId" | "seq">, from: ProjectId): string =>
  unit.projectId === from ? `U${unit.seq}` : `${unit.projectId}/U${unit.seq}`;

export function resolveUnitRef(db: Db, from: ProjectId, ref: string): Unit {
  const m = /^(?:([^/]+)\/)?U?(\d+)$/i.exec(ref);
  if (!m) throw new Error(`"${ref}" is not a unit; name one as U3 or project/U3`);
  const projectId = (m[1] ?? from) as ProjectId;
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) throw new Error(`there is no project ${projectId}`);
  const row = db.prepare("SELECT id FROM units WHERE project_id = ? AND seq = ?").get(projectId, Number(m[2])) as { id: UnitId } | undefined;
  if (!row) throw new Error(`there is no unit ${projectId}/U${m[2]}`);
  return getUnit(db, row.id);
}

// Why a unit of `from` could never start if it came after `on`.
export function cannotComeAfter(db: Db, from: ProjectId, on: Unit): string | null {
  if (on.state === "dropped") return `${unitName(on, from)}, which was dropped`;
  if (on.projectId === from || on.state === "merged" || getProject(db, on.projectId).state !== "framing") return null;
  const seen = new Set<ProjectId>();
  const queue = [...getProject(db, on.projectId).after];
  for (const id of queue) {
    if (id === from) return `${unitName(on, from)}, but project ${on.projectId} only starts once ${from} closes`;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...getProject(db, id).after);
  }
  return null;
}

export function listUnits(db: Db, projectId: ProjectId): Unit[] {
  const after = new Map<UnitId, UnitId[]>();
  for (const d of db
    .prepare("SELECT d.unit_id, d.depends_on FROM unit_deps d JOIN units u ON u.id = d.unit_id WHERE u.project_id = ? ORDER BY d.depends_on")
    .all(projectId) as { unit_id: UnitId; depends_on: UnitId }[])
    after.set(d.unit_id, [...(after.get(d.unit_id) ?? []), d.depends_on]);
  return (db.prepare("SELECT * FROM units WHERE project_id = ? ORDER BY seq").all(projectId) as Record<string, unknown>[]).map((r) =>
    toUnit(r, after.get(r.id as UnitId) ?? []),
  );
}

function toAttempt(r: Record<string, unknown>): Attempt {
  return {
    id: r.id as AttemptId,
    unitId: r.unit_id as UnitId,
    n: r.n as number,
    agentNo: r.agent_no as number,
    guidanceSha: (r.guidance_sha as string | null) ?? null,
    notesSha: (r.notes_sha as string | null | undefined) ?? null,
    role: (r.role as Role | null) ?? null,
    state: r.state as Attempt["state"],
    harness: r.harness as string,
    model: (r.model as string | null) ?? null,
    pluginVersions: JSON.parse(r.plugin_versions_json as string),
    pid: (r.pid as number | null) ?? null,
    worktreePath: (r.worktree_path as string | null) ?? null,
    branch: (r.branch as string | null) ?? null,
    baseSha: (r.base_sha as Attempt["baseSha"]) ?? null,
    headSha: (r.head_sha as Attempt["headSha"]) ?? null,
    handoffStatus: (r.handoff_status as Attempt["handoffStatus"]) ?? null,
    failureMode: (r.failure_mode as Attempt["failureMode"]) ?? null,
    exitCode: (r.exit_code as number | null) ?? null,
    stopNote: (r.stop_note as string | null) ?? null,
    tokensIn: r.tokens_in as number,
    tokensOut: r.tokens_out as number,
    contextPeak: r.context_peak as number,
    costUsd: (r.cost_usd as number | undefined) ?? 0,
    sessionId: (r.session_id as string | null) ?? null,
    resumesAttemptId: (r.resumes_attempt_id as AttemptId | null) ?? null,
    limitedUntil: (r.limited_until as string | null | undefined) ?? null,
    skills: JSON.parse((r.skills_json as string | undefined) ?? "[]"),
    missingSkills: JSON.parse((r.missing_skills_json as string | undefined) ?? "[]"),
    startedAt: (r.started_at as IsoTime | null) ?? null,
    endedAt: (r.ended_at as IsoTime | null) ?? null,
  };
}

// A plan row is an agent job, not a slice of work: it is named by its agent, "A13", once one has started.
export function jobLabel(db: Db, unit: Pick<Unit, "id" | "type">): string {
  const a = db.prepare("SELECT agent_no FROM attempts WHERE unit_id = ? ORDER BY id DESC LIMIT 1").get(unit.id) as { agent_no: number } | undefined;
  return a ? `A${a.agent_no}` : `its ${unit.type} (not started)`;
}

// The first agent run on a unit, "A4".
export function firstAgentRef(db: Db, unit: Pick<Unit, "id" | "seq">): string {
  const a = db.prepare("SELECT agent_no FROM attempts WHERE unit_id = ? ORDER BY id LIMIT 1").get(unit.id) as { agent_no: number } | undefined;
  return a ? `A${a.agent_no}` : `U${unit.seq}`;
}

// The agent run that did a job, "A4", or its unit, "U7", before any run has started; for a header that must always name something.
export function agentRef(db: Db, unit: Pick<Unit, "id" | "seq" | "type">): string {
  const label = jobLabel(db, unit);
  return /^A\d+$/.test(label) ? label : `U${unit.seq}`;
}

export function createAttempt(db: Db, unitId: UnitId, harness: string, model: string | null): Attempt {
  const id = db.transaction(() => {
    const n = (db.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS next FROM attempts WHERE unit_id = ?").get(unitId) as { next: number }).next;
    const agentNo = (
      db
        .prepare(
          "SELECT COUNT(*) + 1 AS next FROM attempts a JOIN units u ON u.id = a.unit_id WHERE u.project_id = (SELECT project_id FROM units WHERE id = ?)",
        )
        .get(unitId) as { next: number }
    ).next;
    return Number(
      db.prepare("INSERT INTO attempts (unit_id, n, agent_no, harness, model) VALUES (?, ?, ?, ?, ?)").run(unitId, n, agentNo, harness, model).lastInsertRowid,
    );
  })();
  return getAttempt(db, id as AttemptId);
}

export function getAttempt(db: Db, id: AttemptId): Attempt {
  const r = db.prepare("SELECT * FROM attempts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`attempt ${id} not found`);
  return toAttempt(r);
}

export function listAttempts(db: Db, unitId: UnitId): Attempt[] {
  return (db.prepare("SELECT * FROM attempts WHERE unit_id = ? ORDER BY n").all(unitId) as Record<string, unknown>[]).map(toAttempt);
}

const ATTEMPT_COLUMNS = {
  harness: "harness",
  state: "state",
  pid: "pid",
  notesSha: "notes_sha",
  worktreePath: "worktree_path",
  branch: "branch",
  baseSha: "base_sha",
  headSha: "head_sha",
  handoffStatus: "handoff_status",
  failureMode: "failure_mode",
  exitCode: "exit_code",
  stopNote: "stop_note",
  tokensIn: "tokens_in",
  tokensOut: "tokens_out",
  contextPeak: "context_peak",
  startedAt: "started_at",
  endedAt: "ended_at",
  pluginVersions: "plugin_versions_json",
  model: "model",
  skills: "skills_json",
  missingSkills: "missing_skills_json",
  sessionId: "session_id",
  resumesAttemptId: "resumes_attempt_id",
  role: "role",
  limitedUntil: "limited_until",
} as const satisfies Partial<Record<keyof Attempt, string>>;

export function updateAttempt(db: Db, id: AttemptId, patch: Partial<Pick<Attempt, keyof typeof ATTEMPT_COLUMNS>>): void {
  const entries = Object.entries(patch) as [keyof typeof ATTEMPT_COLUMNS, unknown][];
  if (!entries.length) return;
  const sets = entries.map(([k]) => `${ATTEMPT_COLUMNS[k]} = ?`).join(", ");
  const values = entries.map(([k, v]) => (k === "pluginVersions" || k === "skills" || k === "missingSkills" ? JSON.stringify(v) : v));
  db.prepare(`UPDATE attempts SET ${sets} WHERE id = ?`).run(...values, id);
}

export function addEnvironment(
  db: Db,
  e: { id: string; name: string; provider: Provider; capacity: number; providerConfig?: Record<string, unknown> },
): Environment {
  db.prepare("INSERT INTO environments (id, name, provider, provider_config_json, capacity, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    e.id,
    e.name,
    e.provider,
    JSON.stringify(e.providerConfig ?? {}),
    e.capacity,
    now(),
  );
  return getEnvironment(db, e.id as EnvironmentId);
}

// History stays in events; what goes is the environment itself, its values, settings, and finished leases.
export function deleteEnvironment(db: Db, id: EnvironmentId): void {
  getEnvironment(db, id);
  const using = (db.prepare("SELECT id FROM projects WHERE environment_id = ? AND state <> 'closed' ORDER BY id").all(id) as { id: string }[]).map((p) => p.id);
  if (using.length) throw new Error(`environment ${id} is used by ${using.join(", ")}; move those projects to another environment first`);
  const busy = db
    .prepare("SELECT COUNT(*) AS n FROM leases WHERE environment_id = ? AND (state IN ('queued', 'active') OR kept_until IS NOT NULL)")
    .get(id) as { n: number };
  if (busy.n) throw new Error(`environment ${id} has slots in use or kept; wait for them or delete the kept ones first`);
  db.transaction(() => {
    db.prepare("UPDATE projects SET environment_id = NULL WHERE environment_id = ?").run(id);
    db.prepare("DELETE FROM leases WHERE environment_id = ?").run(id);
    db.prepare("DELETE FROM environment_values WHERE environment_id = ?").run(id);
    db.prepare("DELETE FROM settings WHERE scope = 'environment' AND scope_id = ?").run(id);
    db.prepare("DELETE FROM environments WHERE id = ?").run(id);
    recordEvent(db, "environment.deleted", {}, { environment: id });
  })();
}

export function getEnvironment(db: Db, id: EnvironmentId): Environment {
  const r = db.prepare("SELECT * FROM environments WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new Error(`environment ${id} not found`);
  return {
    id: r.id as EnvironmentId,
    name: r.name as string,
    provider: r.provider as Provider,
    providerConfig: JSON.parse(r.provider_config_json as string),
    capacity: r.capacity as number,
    answers: { ...emptyAnswers(), ...(JSON.parse(r.answers_json as string) as Partial<Answers>) },
    createdAt: r.created_at as IsoTime,
  };
}

export function updateEnvironment(db: Db, id: EnvironmentId, patch: { name?: string; capacity?: number }): Environment {
  const before = getEnvironment(db, id);
  if (patch.capacity !== undefined && (!Number.isInteger(patch.capacity) || patch.capacity < 0)) throw new Error("capacity must be a whole number, 0 or more");
  if (patch.name !== undefined && !patch.name.trim()) throw new Error("name must not be empty");
  const next = { name: patch.name?.trim() ?? before.name, capacity: patch.capacity ?? before.capacity };
  db.prepare("UPDATE environments SET name = ?, capacity = ? WHERE id = ?").run(next.name, next.capacity, id);
  recordEvent(db, "environment.updated", {}, { environment: id, from: { name: before.name, capacity: before.capacity }, to: next });
  return getEnvironment(db, id);
}

export function setProjectStanding(db: Db, projectId: ProjectId, standing: boolean): void {
  getProject(db, projectId);
  db.prepare("UPDATE projects SET standing = ? WHERE id = ?").run(standing ? 1 : 0, projectId);
  recordEvent(db, "project.standing", { projectId }, { standing });
}

export function setProjectEnvironment(db: Db, projectId: ProjectId, environmentId: EnvironmentId | null): void {
  if (environmentId) getEnvironment(db, environmentId);
  db.prepare("UPDATE projects SET environment_id = ? WHERE id = ?").run(environmentId, projectId);
  recordEvent(db, "project.environment", { projectId }, { environment: environmentId });
}

export function setRepoUrl(db: Db, repoId: RepoId, url: string): void {
  const before = (db.prepare("SELECT url FROM repos WHERE id = ?").get(repoId) as { url: string } | undefined)?.url;
  db.prepare("UPDATE repos SET url = ? WHERE id = ?").run(url, repoId);
  if (before !== url) recordEvent(db, "repo.url", {}, { repo: repoId, from: before ?? null, to: url });
}

// Units that still have a pull or merge request open on the repo: changing how it lands would strand them.
export function openRequestUnits(db: Db, repoId: RepoId): { projectId: ProjectId; seq: number }[] {
  return (
    db
      .prepare(
        `SELECT u.project_id, u.seq FROM units u JOIN merge_requests m ON m.unit_id = u.id
         WHERE u.repo_id = ? AND u.state NOT IN ('merged', 'dropped') ORDER BY u.id`,
      )
      .all(repoId) as { project_id: ProjectId; seq: number }[]
  ).map((r) => ({ projectId: r.project_id, seq: r.seq }));
}

export function setRepoForge(db: Db, repoId: RepoId, forge: Forge, pushConfirmed = false): void {
  db.prepare("UPDATE repos SET forge = ?, push_confirmed = ? WHERE id = ?").run(forge, forge === "none" && pushConfirmed ? 1 : 0, repoId);
  recordEvent(db, "repo.forge", {}, { repo: repoId, forge, pushConfirmed: forge === "none" && pushConfirmed });
}

export function addUnitNote(db: Db, unitId: UnitId, note: string): void {
  const row = db.prepare("SELECT notes_json, project_id FROM units WHERE id = ?").get(unitId) as { notes_json: string; project_id: ProjectId };
  const notes = [...(JSON.parse(row.notes_json) as string[]), note];
  db.prepare("UPDATE units SET notes_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(notes), now(), unitId);
  recordEvent(db, "unit.note", { projectId: row.project_id, unitId }, { note });
}

export function insertDeveloperNote(
  db: Db,
  unit: Pick<Unit, "id" | "projectId">,
  body: string,
  fields: { route: string; steer_id?: number; attempt_id?: number; reason?: string },
): number {
  const id = Number(
    db
      .prepare("INSERT INTO developer_notes (unit_id, body, route, steer_id, attempt_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(unit.id, body, fields.route, fields.steer_id ?? null, fields.attempt_id ?? null, fields.reason ?? null, now()).lastInsertRowid,
  );
  recordEvent(db, "unit.developer_note", { projectId: unit.projectId, unitId: unit.id }, { note: id, route: fields.route });
  return id;
}

export function listProjects(db: Db): Project[] {
  return (db.prepare("SELECT id FROM projects ORDER BY created_at").all() as { id: ProjectId }[]).map((r) => getProject(db, r.id));
}

export function projectRepos(db: Db, projectId: ProjectId): ProjectRepo[] {
  return (
    db.prepare("SELECT repo_id, target FROM project_repos WHERE project_id = ? ORDER BY repo_id").all(projectId) as {
      repo_id: RepoId;
      target: string | null;
    }[]
  ).map((r) => ({ ...getRepo(db, r.repo_id), target: r.target }));
}

// The branch a project's work in a repo goes to: its target, or the repo's default branch.
export function targetBranch(db: Db, projectId: ProjectId, repoId: RepoId): string {
  const row = db.prepare("SELECT target FROM project_repos WHERE project_id = ? AND repo_id = ?").get(projectId, repoId) as
    { target: string | null } | undefined;
  return row?.target ?? getRepo(db, repoId).defaultBranch;
}

// The branch a unit starts from and merges into: the one it names or began from, else its project's target.
export function unitBase(db: Db, unit: Pick<Unit, "base" | "projectId" | "repoId">): string {
  return unit.base ?? targetBranch(db, unit.projectId, unit.repoId!);
}

export function setProjectTarget(db: Db, projectId: ProjectId, repoId: RepoId, branch: string | null): void {
  const changed = db
    .prepare("UPDATE project_repos SET target = ? WHERE project_id = ? AND repo_id = ? AND target IS NOT ?")
    .run(branch, projectId, repoId, branch);
  if (changed.changes) recordEvent(db, "project.target_changed", { projectId }, { repo: repoId, branch });
}

// What the project's agent sessions have cost; watchman turns belong to threads, which can span projects.
export function projectCost(db: Db, projectId: ProjectId): number {
  const r = db.prepare("SELECT COALESCE(SUM(a.cost_usd), 0) AS usd FROM attempts a JOIN units u ON u.id = a.unit_id WHERE u.project_id = ?").get(projectId) as {
    usd: number;
  };
  return r.usd;
}

export function setAndon(db: Db, projectId: ProjectId, reason: string | null): void {
  db.transaction(() => {
    if (reason) {
      db.prepare(
        `UPDATE threads SET reported_json = json_remove(reported_json, '$.' || json_quote(@project))
         WHERE id IN (SELECT thread_id FROM thread_projects WHERE project_id = @project)
           AND json_extract(reported_json, '$.' || json_quote(@project)) LIKE 'andon:%'
           AND EXISTS (SELECT 1 FROM projects WHERE id = @project AND COALESCE(andon_reason, '') = '')`,
      ).run({ project: projectId });
    }
    db.prepare("UPDATE projects SET andon_reason = ? WHERE id = ?").run(reason, projectId);
    recordEvent(db, reason ? "project.andon" : "project.andon_cleared", { projectId }, { reason });
    if (!reason) resolveStopReports(db, projectId);
  })();
}

function resolveStopReports(db: Db, projectId: ProjectId): void {
  const open = db
    .prepare(
      "SELECT id, kind, unit_id FROM gates WHERE project_id = ? AND kind = 'report' AND state = 'open' AND question LIKE '% has stopped; report in thread %'",
    )
    .all(projectId) as { id: number; kind: string; unit_id: UnitId | null }[];
  for (const g of open) {
    db.prepare("UPDATE gates SET state = 'answered', answer = 'seen', resolved_at = ? WHERE id = ?").run(now(), g.id);
    recordEvent(db, "gate.answered", { projectId, unitId: g.unit_id }, { gate: g.id, kind: g.kind, answer: "seen", by: "andon cleared" });
  }
}

const PROJECT_NAME_MAX = 100;

export function checkProjectName(name: unknown): string {
  const next = typeof name === "string" ? name.trim() : "";
  if (!next) throw new Error("a project name cannot be empty");
  if (next.length > PROJECT_NAME_MAX) throw new Error(`a project name is at most ${PROJECT_NAME_MAX} characters`);
  return next;
}

// Only the label changes: the id is what URLs, mentions and records refer to.
export function renameProject(db: Db, projectId: ProjectId, name: string): void {
  const before = getProject(db, projectId).name;
  const next = checkProjectName(name);
  if (next === before) return;
  db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(next, projectId);
  recordEvent(db, "project.renamed", { projectId }, { from: before, to: next });
}

export function setMergePolicy(db: Db, projectId: ProjectId, policy: Project["mergePolicy"]): void {
  const before = getProject(db, projectId).mergePolicy;
  db.prepare("UPDATE projects SET merge_policy = ? WHERE id = ?").run(policy, projectId);
  if (before !== policy) recordEvent(db, "project.merge_policy", { projectId }, { from: before, to: policy });
}

export function setProjectState(db: Db, projectId: ProjectId, state: Project["state"]): void {
  db.prepare("UPDATE projects SET state = ?, closed_at = CASE WHEN ? = 'closed' THEN ? ELSE closed_at END WHERE id = ?").run(state, state, now(), projectId);
  recordEvent(db, "project.state", { projectId }, { state });
  // What the planner or a unit lead was still asking means nothing once the project is done; a report is a notice, and stays until it is seen.
  if (state === "closed") {
    const open = db.prepare("SELECT id FROM gates WHERE project_id = ? AND state = 'open' AND kind IN ('planner', 'lead')").all(projectId) as { id: number }[];
    for (const g of open) {
      db.prepare("UPDATE gates SET state = 'cancelled', resolved_at = ? WHERE id = ?").run(now(), g.id);
      recordEvent(db, "gate.cancelled", { projectId }, { gate: g.id, reason: "the project closed" });
    }
  }
}

export function reopenProject(db: Db, projectId: ProjectId): void {
  if (getProject(db, projectId).state !== "closed") throw new Error(`project ${projectId} is not closed`);
  setProjectState(db, projectId, "active");
  db.prepare("UPDATE projects SET closed_at = NULL WHERE id = ?").run(projectId);
}

export interface UnitDepRow {
  unitId: UnitId;
  dependsOn: UnitId;
}

export function addDep(db: Db, dep: UnitDepRow): void {
  db.prepare("INSERT OR IGNORE INTO unit_deps (unit_id, depends_on) VALUES (?, ?)").run(dep.unitId, dep.dependsOn);
}

export function listDeps(db: Db, projectId: ProjectId): UnitDepRow[] {
  return (
    db.prepare("SELECT d.unit_id, d.depends_on FROM unit_deps d JOIN units u ON u.id = d.unit_id WHERE u.project_id = ?").all(projectId) as {
      unit_id: UnitId;
      depends_on: UnitId;
    }[]
  ).map((r) => ({ unitId: r.unit_id, dependsOn: r.depends_on }));
}

export function listAllDeps(db: Db): UnitDepRow[] {
  return (db.prepare("SELECT unit_id, depends_on FROM unit_deps ORDER BY unit_id, depends_on").all() as { unit_id: UnitId; depends_on: UnitId }[]).map((r) => ({
    unitId: r.unit_id,
    dependsOn: r.depends_on,
  }));
}

export interface Gate {
  id: number;
  projectId: ProjectId;
  unitId: UnitId | null;
  question: string;
  options: string[];
  defaultOption: string | null;
  state: "open" | "answered" | "defaulted" | "cancelled";
  answer: string | null;
  kind: string;
  createdAt: IsoTime;
  resolvedAt: IsoTime | null;
}

export function addGate(
  db: Db,
  g: { projectId: ProjectId; unitId?: UnitId | null; question: string; options: string[]; defaultOption?: string | null; kind: string },
): number {
  const id = Number(
    db
      .prepare("INSERT INTO gates (project_id, unit_id, kind, question, options_json, default_option, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(g.projectId, g.unitId ?? null, g.kind, g.question, JSON.stringify(g.options), g.defaultOption ?? null, now()).lastInsertRowid,
  );
  recordEvent(db, "gate.opened", { projectId: g.projectId, unitId: g.unitId ?? null }, { gate: id, kind: g.kind, question: g.question });
  return id;
}

function toGate(r: Record<string, unknown>): Gate {
  return {
    id: r.id as number,
    projectId: r.project_id as ProjectId,
    unitId: (r.unit_id as UnitId | null) ?? null,
    question: r.question as string,
    kind: r.kind as string,
    options: JSON.parse(r.options_json as string),
    defaultOption: (r.default_option as string | null) ?? null,
    state: r.state as Gate["state"],
    answer: (r.answer as string | null) ?? null,
    createdAt: r.created_at as IsoTime,
    resolvedAt: (r.resolved_at as IsoTime | null) ?? null,
  };
}

export function listGates(db: Db, projectId: ProjectId | null, state?: Gate["state"]): Gate[] {
  const rows = db
    .prepare(`SELECT * FROM gates WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR state = ?) ORDER BY id`)
    .all(projectId, projectId, state ?? null, state ?? null) as Record<string, unknown>[];
  return rows.map(toGate);
}

// A question from the unit's lead to the developer that nobody has answered yet; nothing may start on the unit while it is open.
export function openLeadGate(db: Db, unitId: UnitId): Gate | null {
  const row = db.prepare("SELECT * FROM gates WHERE unit_id = ? AND kind = 'lead' AND state = 'open' ORDER BY id LIMIT 1").get(unitId) as
    Record<string, unknown> | undefined;
  return row ? toGate(row) : null;
}

export function getGate(db: Db, id: number): Gate {
  const row = db.prepare("SELECT * FROM gates WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`gate ${id} not found`);
  return toGate(row);
}

export function answerGate(db: Db, id: number, answer: string): Gate {
  const row = db.prepare("SELECT * FROM gates WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`gate ${id} not found`);
  const gate = toGate(row);
  if (gate.state !== "open") throw new Error(`gate ${id} is ${gate.state}`);
  if (gate.options.length && !gate.options.includes(answer)) throw new Error(`answer must be one of: ${gate.options.join(", ")}`);
  db.transaction(() => {
    db.prepare("UPDATE gates SET state = 'answered', answer = ?, resolved_at = ? WHERE id = ?").run(answer, now(), id);
    recordEvent(db, "gate.answered", { projectId: gate.projectId, unitId: gate.unitId }, { gate: id, kind: gate.kind, answer });
    const change = scopeChangeOfGate(db, id);
    if (change?.state === "proposed") answerScopeChange(db, change, answer === "agree");
  })();
  return { ...gate, state: "answered", answer };
}

// The developer clears a gate without answering it. What waited on the answer sees a dismissal, never an answer.
export function dismissGate(db: Db, id: number): Gate {
  const gate = getGate(db, id);
  if (gate.state !== "open") throw new Error(`gate ${id} is ${gate.state}`);
  db.prepare("UPDATE gates SET state = 'cancelled', resolved_at = ? WHERE id = ?").run(now(), id);
  recordEvent(
    db,
    "gate.cancelled",
    { projectId: gate.projectId, unitId: gate.unitId },
    { gate: id, kind: gate.kind, by: "developer", reason: "the developer dismissed it" },
  );
  withdrawScopeChange(db, id);
  return { ...gate, state: "cancelled" };
}

export function bumpMaxAttempts(db: Db, unitId: UnitId, to: number): void {
  db.prepare("UPDATE units SET max_attempts = MAX(max_attempts, ?), updated_at = ? WHERE id = ?").run(to, now(), unitId);
}

export const PLANNER_ANDON = "planner failed to produce a valid plan";

// A stuck work unit waits again with one more try. A planning round never runs twice, so a stuck one is dropped, which
// starts a new round, and the andon its failures raised is cleared.
export function retryUnit(db: Db, unitId: UnitId, note: string): void {
  const unit = getUnit(db, unitId);
  if (unit.state !== "stuck") throw new Error(`U${unit.seq} is ${unit.state}; only a stuck unit can be retried`);
  const reason = note || "retried by the developer";
  if (unit.type === "plan") {
    const { andonReason } = getProject(db, unit.projectId);
    if (andonReason && !andonReason.startsWith(PLANNER_ANDON)) throw new Error(`the project's andon is raised (${andonReason}); clear it to plan again`);
    if (listUnits(db, unit.projectId).some((u) => u.type === "plan" && (u.state === "waiting" || u.state === "building")))
      throw new Error("a planning round is already running");
    transitionUnit(db, unit.id, "dropped", { by: "developer", reason: `${reason}; a new planning round starts` });
    if (andonReason) setAndon(db, unit.projectId, null);
    return;
  }
  if (note.trim()) insertDeveloperNote(db, unit, note, { route: "saved" });
  bumpMaxAttempts(db, unit.id, listAttempts(db, unit.id).filter((a) => a.role === "worker").length + 1);
  transitionUnit(db, unit.id, "waiting", { by: "developer", reason });
}

export function setUnitProof(db: Db, unitId: UnitId, proof: (UnitProof | null)[]): void {
  const unit = getUnit(db, unitId);
  db.prepare("UPDATE units SET proof_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(alignedProof(unit.acceptance, proof)), now(), unitId);
}

export function amendUnit(
  db: Db,
  unitId: UnitId,
  patch: { title?: string; goal?: string; acceptance?: string[]; proof?: (UnitProof | null)[]; context?: string[] },
): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.title !== undefined) (sets.push("title = ?"), values.push(patch.title));
  if (patch.goal !== undefined) (sets.push("goal = ?"), values.push(patch.goal));
  if (patch.acceptance !== undefined) {
    sets.push("acceptance_json = ?", "proof_json = ?");
    values.push(JSON.stringify(patch.acceptance), JSON.stringify(alignedProof(patch.acceptance, patch.proof)));
  }
  if (patch.context !== undefined) (sets.push("context_json = ?"), values.push(JSON.stringify(patch.context)));
  if (!sets.length) return;
  db.prepare(`UPDATE units SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...values, now(), unitId);
}

export function setProjectRefs(db: Db, projectId: ProjectId, refs: string[]): void {
  db.prepare("UPDATE projects SET refs_json = ? WHERE id = ?").run(JSON.stringify(refs), projectId);
  recordEvent(db, "project.refs", { projectId }, { refs });
}

export function setMergedSha(db: Db, unitId: UnitId, sha: string): void {
  db.prepare("UPDATE units SET merged_sha = ?, updated_at = ? WHERE id = ?").run(sha, now(), unitId);
}

// A title is only a label, so the developer may change it in any state; the goal the worker was given is never touched.
export function renameUnit(db: Db, unitId: UnitId, title: string): Unit {
  const unit = getUnit(db, unitId);
  const next = title.trim();
  if (!next) throw new Error("a title cannot be empty");
  if (next.length > TITLE_MAX) throw new Error(`a title is at most ${TITLE_MAX} characters; the goal is the place for detail`);
  if (next === unit.title) return unit;
  amendUnit(db, unitId, { title: next });
  recordEvent(db, "unit.renamed", { projectId: unit.projectId, unitId }, { from: unit.title, to: next });
  return getUnit(db, unitId);
}

// Asks for a tag on the commit that merged the unit. Allowed on a unit that has not merged, or one that has merged and not yet been tagged.
export function setUnitTag(db: Db, unitId: UnitId, tag: string | null): Unit {
  const unit = getUnit(db, unitId);
  if (tag !== null) checkTagName(tag);
  if (unit.tagPushedAt) throw new Error(`U${unit.seq} already has ${unit.tag} on the forge`);
  if (tag !== null && unit.type !== "work") throw new Error("only a work unit can carry a tag");
  if (tag !== null && unit.state === "dropped") throw new Error(`U${unit.seq} was dropped, so there is no merge to tag`);
  db.prepare("UPDATE units SET tag = ?, updated_at = ? WHERE id = ?").run(tag, now(), unitId);
  recordEvent(db, "unit.tag", { projectId: unit.projectId, unitId }, { tag });
  return getUnit(db, unitId);
}

export function markTagPushed(db: Db, unitId: UnitId, sha: string): void {
  const unit = getUnit(db, unitId);
  db.prepare("UPDATE units SET tag_pushed_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), unitId);
  recordEvent(db, "unit.tagged", { projectId: unit.projectId, unitId }, { tag: unit.tag, sha });
}

export function setApprovedSha(db: Db, unitId: UnitId, sha: string | null): void {
  db.prepare("UPDATE units SET approved_sha = ?, updated_at = ? WHERE id = ?").run(sha, now(), unitId);
}

// base is the branch the unit's own branch was made from, kept so a later change of the project's target leaves the unit where it began.
export function setUnitBranch(db: Db, unitId: UnitId, branch: string, base: string | null = null): void {
  db.prepare("UPDATE units SET branch = ?, base = COALESCE(base, ?), updated_at = ? WHERE id = ?").run(branch, base, now(), unitId);
}
