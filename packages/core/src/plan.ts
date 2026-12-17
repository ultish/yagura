import { TITLE_MAX } from "./title.js";
import { z } from "zod";
import { resolveSetting } from "./config.js";
import { listDisagreements, markPlanned } from "./disagreements.js";
import { TERMINAL_STATES, type ProjectId, type RepoId, type Unit, type UnitId } from "./domain.js";
import { coverageProblem, finishScopeChanges } from "./scope.js";
import { normalizeAcceptance } from "./verify-guide.js";
import {
  addDep,
  addGate,
  addUnit,
  addUnitNote,
  amendUnit,
  bumpMaxAttempts,
  cannotComeAfter,
  getUnit,
  getUnitBySeq,
  listAttempts,
  listAllDeps,
  openLeadGate,
  projectRepos,
  recordEvent,
  resolveUnitRef,
  transitionUnit,
  unitName,
  type Db,
} from "./store.js";

export const WORK_PLAYBOOKS = [
  "bug-fix",
  "feature",
  "refactoring",
  "perf-issue",
  "hillclimb",
  "prototype",
  "visual-parity",
  "runtime-forensics",
  "trace-forensics",
  "investigation",
  "authoring-a-skill",
] as const;

const AcceptanceItem = z.union([z.string().min(1), z.object({ outcome: z.string().min(1), proof: z.string().min(1).optional() }).strict()]);

const UnitRef = z.string().regex(/^U\d+$/, "unit references look like U3");

export const PlanUnit = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9-]*$/, "keys are lowercase words, e.g. discount-create"),
    repo: z.string(),
    base: z.string().min(1).optional(),
    title: z.string().trim().min(1).max(TITLE_MAX),
    goal: z.string().min(1),
    acceptance: z.array(AcceptanceItem).min(1),
    context: z.array(z.string()).default([]),
    after: z.array(z.string()).default([]),
    refs: z.array(z.string().min(1)).default([]),
    playbook: z.enum(WORK_PLAYBOOKS).default("feature"),
    scaffold: z.boolean().default(false),
    // A tag yagura puts on the commit that merges this unit and pushes to the forge; a worker never tags.
    tag: z.string().min(1).optional(),
    timeboxMinutes: z.number().int().positive().max(240).optional(),
    disagreement: z.number().int().positive().optional(),
  })
  .strict();

export const PlanDelta = z
  .object({
    add: z.array(PlanUnit).default([]),
    amend: z
      .array(
        z
          .object({
            unit: UnitRef,
            title: z.string().trim().min(1).max(TITLE_MAX).optional(),
            goal: z.string().min(1).optional(),
            acceptance: z.array(AcceptanceItem).min(1).optional(),
            context: z.array(z.string()).optional(),
            after: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .default([]),
    retry: z.array(z.object({ unit: UnitRef, note: z.string().min(1) }).strict()).default([]),
    cancel: z.array(z.object({ unit: UnitRef, reason: z.string().min(1) }).strict()).default([]),
    gates: z.array(z.object({ question: z.string().min(1), options: z.array(z.string()).min(2), default: z.string() }).strict()).default([]),
    // For each scope change the developer agreed to: who owns every outcome the unit dropped.
    scope: z
      .array(
        z
          .object({
            change: z.number().int().positive(),
            covers: z.array(z.object({ outcome: z.number().int().positive(), by: z.string().min(1), why: z.string().optional() }).strict()),
          })
          .strict(),
      )
      .default([]),
    done: z.boolean().default(false),
    summary: z.string().default(""),
  })
  .strict()
  .superRefine((d, ctx) => {
    for (const g of d.gates)
      if (!g.options.includes(g.default))
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `gate "${g.question}": default must be one of its options`, path: ["gates"] });
  });
export type PlanDelta = z.output<typeof PlanDelta>;

export class PlanRejected extends Error {}

function assertAcyclic(db: Db, projectId: ProjectId): void {
  const name = (id: UnitId) => unitName(getUnit(db, id), projectId);
  const edges = new Map<UnitId, UnitId[]>();
  for (const d of listAllDeps(db)) edges.set(d.unitId, [...(edges.get(d.unitId) ?? []), d.dependsOn]);
  const state = new Map<UnitId, "visiting" | "done">();
  const visit = (u: UnitId, path: UnitId[]): void => {
    if (state.get(u) === "done") return;
    if (state.get(u) === "visiting") throw new PlanRejected(`dependency cycle through units ${[...path, u].map(name).join(" -> ")}`);
    state.set(u, "visiting");
    for (const next of edges.get(u) ?? []) visit(next, [...path, u]);
    state.set(u, "done");
  };
  for (const u of edges.keys()) visit(u, []);
}

export interface ApplyResult {
  added: Unit[];
  warnings: string[];
}

// `earlier` holds the units a proposal created before this delta, by "project/key".
export function applyDelta(
  db: Db,
  projectId: ProjectId,
  delta: PlanDelta,
  drainId: number | null,
  earlier: ReadonlyMap<string, Unit> = new Map(),
): ApplyResult {
  return db.transaction((): ApplyResult => {
    const repos = new Set(projectRepos(db, projectId).map((r) => r.id as string));
    const warnings: string[] = [];
    const unitRef = (ref: string, what: string): Unit => {
      try {
        return getUnitBySeq(db, projectId, Number(ref.slice(1)));
      } catch {
        throw new PlanRejected(`${what}: ${ref} does not exist in this project`);
      }
    };

    const keys = new Set<string>();
    for (const a of delta.add) {
      if (keys.has(a.key)) throw new PlanRejected(`duplicate key "${a.key}" in add`);
      keys.add(a.key);
      if (!repos.has(a.repo)) throw new PlanRejected(`${a.key}: repo "${a.repo}" is not part of this project (${[...repos].join(", ")})`);
    }

    const created = new Map<string, Unit>();
    for (const a of delta.add) {
      const sctx = { projectId, repoId: a.repo as RepoId };
      const timebox = resolveSetting(db, "timebox.work_seconds", sctx).value;
      const maxAttempts = resolveSetting(db, "max_attempts", sctx).value;
      const disagreed = a.disagreement === undefined ? undefined : listDisagreements(db, { projectId }).find((x) => x.id === a.disagreement);
      const because = disagreed
        ? `On U${getUnit(db, disagreed.unitId).seq} you disagreed with "${disagreed.about}". You said: "${disagreed.reason}". This unit follows that up.`
        : null;
      const unit = addUnit(db, {
        projectId,
        type: "work",
        repoId: a.repo as RepoId,
        base: a.base ?? null,
        title: a.title,
        goal: a.goal,
        ...normalizeAcceptance(a.acceptance),
        context: [...a.context, ...(because ? [because] : [])],
        playbook: a.playbook,
        tag: a.tag ?? null,
        scaffold: a.scaffold,
        refs: a.refs,
        timeboxSeconds: a.timeboxMinutes ? a.timeboxMinutes * 60 : timebox,
        maxAttempts,
      });
      if (drainId !== null) db.prepare("UPDATE units SET created_by_drain_id = ? WHERE id = ?").run(drainId, unit.id);
      created.set(a.key, getUnit(db, unit.id));
      if (a.disagreement !== undefined) {
        const d = listDisagreements(db, { projectId }).find((x) => x.id === a.disagreement);
        if (!d) throw new PlanRejected(`${a.key}: there is no disagreement D${a.disagreement} in this project`);
        if (d.state !== "open") throw new PlanRejected(`${a.key}: D${d.id} is already ${d.state}`);
        markPlanned(db, d.id, unit.id);
      }
    }

    const named = (name: string, ref: string): Unit => {
      const own = ref.startsWith(`${projectId}/`) ? ref.slice(projectId.length + 1) : ref;
      const made = created.get(own) ?? earlier.get(ref);
      if (made) return made;
      if (!/^(?:[^/]+\/)?U\d+$/.test(ref))
        throw new PlanRejected(`${name} comes after "${ref}", which is neither a key in this delta nor an existing unit (U3, or project/U3)`);
      try {
        return resolveUnitRef(db, projectId, ref);
      } catch (e) {
        throw new PlanRejected(`${name} comes after ${ref}: ${(e as Error).message}`);
      }
    };
    const after = (unit: Unit, name: string, refs: string[]) => {
      for (const ref of refs) {
        const on = named(name, ref);
        const refused = cannotComeAfter(db, projectId, on);
        if (refused) throw new PlanRejected(`${name} comes after ${refused}`);
        addDep(db, { unitId: unit.id, dependsOn: on.id });
      }
    };
    for (const a of delta.add) after(created.get(a.key)!, a.key, a.after);
    assertAcyclic(db, projectId);

    for (const m of delta.amend) {
      const u = unitRef(m.unit, "amend");
      const started = listAttempts(db, u.id).some((a) => a.role !== "lead");
      const blocked = u.state === "stuck" && m.after !== undefined && u.after.some((id) => getUnit(db, id).state === "dropped");
      if (started || (u.state !== "waiting" && !blocked)) throw new PlanRejected(`amend: ${m.unit} has already started (${u.state})`);
      amendUnit(db, u.id, { title: m.title, goal: m.goal, ...(m.acceptance ? normalizeAcceptance(m.acceptance) : {}), context: m.context });
      if (m.after) {
        db.prepare("DELETE FROM unit_deps WHERE unit_id = ?").run(u.id);
        after(u, m.unit, m.after);
      }
      if (blocked) transitionUnit(db, u.id, "waiting", { by: "planner", drain: drainId });
    }
    assertAcyclic(db, projectId);

    for (const r of delta.retry) {
      const u = unitRef(r.unit, "retry");
      if (u.state !== "stuck") throw new PlanRejected(`retry: ${r.unit} is ${u.state}; only stuck units can be retried`);
      if (openLeadGate(db, u.id))
        throw new PlanRejected(`retry: ${r.unit}'s unit lead has a question open for the developer; leave the unit until it is answered`);
      addUnitNote(db, u.id, `Planner: ${r.note}`);
      bumpMaxAttempts(db, u.id, listAttempts(db, u.id).length + 1);
      transitionUnit(db, u.id, "waiting", { by: "planner", drain: drainId });
    }

    for (const c of delta.cancel) {
      const u = unitRef(c.unit, "cancel");
      if (TERMINAL_STATES.has(u.state)) warnings.push(`${c.unit} is already ${u.state}`);
      else if (u.state === "building") warnings.push(`${c.unit} is being built and was not cancelled; cancel it again once it is not`);
      else transitionUnit(db, u.id, "dropped", { by: "planner", reason: c.reason, drain: drainId });
    }

    for (const g of delta.gates) addGate(db, { projectId, question: g.question, options: g.options, defaultOption: g.default, kind: "planner" });

    const problem = coverageProblem(db, projectId, delta.scope, keys);
    if (problem) throw new PlanRejected(problem);
    finishScopeChanges(db, projectId, delta.scope, (by) => (created.has(by) ? `U${created.get(by)!.seq}` : by));

    recordEvent(db, "plan.applied", { projectId }, { drain: drainId, added: [...created.values()].map((u) => `U${u.seq}`), warnings, done: delta.done });
    return { added: [...created.values()], warnings };
  })();
}
