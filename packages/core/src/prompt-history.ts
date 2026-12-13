import type { Bootstrap } from "./config.js";
import type { ProjectId } from "./domain.js";
import { defaultGuidance, effectiveGuidance, promptSha, standingFor, type HistoryRole, type PromptKind } from "./prompts.js";
import { getRecord } from "./records.js";
import type { Db } from "./store.js";

// One version of a role's guidance or notes in a project, and how work went under it. Deliberately no tokens or cost:
// versions are compared by what was rejected, not by what was spent.
export interface PromptVersion {
  // Null for runs from before yagura recorded which version they got.
  sha: string | null;
  text: string | null;
  current: boolean;
  units: number;
  sentBack: number;
  rounds: number;
  disagreements: number;
  // Units reverted, or failing trunk CI, after they landed.
  reverted: number;
}

export interface PromptHistory {
  guidance: PromptVersion[];
  notes: PromptVersion[];
}

interface Run {
  id: number;
  unitId: number;
  n: number;
  role: string;
  guidance: string | null;
  notes: string | null;
  startedAt: string;
}

export function promptHistory(db: Db, boot: Bootstrap, projectId: ProjectId, role: HistoryRole): PromptHistory {
  const runs = db
    .prepare(
      `SELECT a.id, a.unit_id AS unitId, a.n, a.role, a.guidance_sha AS guidance, a.notes_sha AS notes, COALESCE(a.started_at, '') AS startedAt
       FROM attempts a JOIN units u ON u.id = a.unit_id WHERE u.project_id = ? AND a.role IS NOT NULL AND a.harness NOT LIKE 'yagura-%' ORDER BY a.id`,
    )
    .all(projectId) as Run[];
  const mine = runs.filter((r) => r.role === role);
  const planned = db
    .prepare(
      `SELECT u.id AS unitId, d.planner_attempt_id AS runId FROM units u JOIN drains d ON d.id = u.created_by_drain_id
       WHERE u.project_id = ? AND u.type = 'work'`,
    )
    .all(projectId) as { unitId: number; runId: number | null }[];
  const plannerOf = new Map(planned.map((p) => [p.unitId, mine.find((r) => r.id === p.runId)]));

  // The run of this role that answers for what happened to a unit: the planner that planned it, else the role's latest run on it.
  const answering = (unitId: number, upTo: (r: Run) => boolean = () => true) =>
    role === "planner" ? plannerOf.get(unitId) : mine.filter((r) => r.unitId === unitId && upTo(r)).at(-1);

  const worked = role === "planner" ? planned.flatMap((p) => (plannerOf.get(p.unitId) ? [[plannerOf.get(p.unitId)!, p.unitId] as const] : [])) : [];
  if (role !== "planner") worked.push(...mine.map((r) => [r, r.unitId] as const));

  const sentBack = runs
    .filter((r) => r.role === "judge" && getRecord(db, r.id as never, "judge")?.verdict === "changes")
    .flatMap((verdict) => {
      const run = answering(verdict.unitId, (r) => r.n <= verdict.n);
      return run ? [[run, verdict.unitId] as const] : [];
    });

  const disagreed = (
    db.prepare("SELECT unit_id AS unitId, ref, created_at AS at FROM disagreements WHERE project_id = ?").all(projectId) as {
      unitId: number;
      ref: string;
      at: string;
    }[]
  ).flatMap((d) => {
    const named = runs.find((r) => r.unitId === d.unitId && r.id === Number(/^a(\d+):/.exec(d.ref)?.[1]));
    // A disagreement with one agent's line counts against that agent's role only; the planner answers for every unit it planned.
    const run = role !== "planner" && named ? (named.role === role ? named : undefined) : answering(d.unitId, (r) => r.startedAt <= d.at);
    return run ? [[run, d.unitId] as const] : [];
  });

  const reverted = (
    db
      .prepare("SELECT w.unit_id AS unitId FROM retro_watches w JOIN units u ON u.id = w.unit_id WHERE u.project_id = ? AND w.state IN ('reverted', 'failed')")
      .all(projectId) as { unitId: number }[]
  ).flatMap(({ unitId }) => {
    const run = answering(unitId);
    return run ? [[run, unitId] as const] : [];
  });

  const versions = (kind: PromptKind): PromptVersion[] => {
    const current =
      kind === "guidance"
        ? effectiveGuidance(db, boot, role, projectId)
        : { sha: promptSha(standingFor(db, projectId, role)), text: standingFor(db, projectId, role) };
    const seen = db
      .prepare("SELECT sha, created_at AS at FROM project_prompt_versions WHERE project_id = ? AND role = ? AND kind = ? ORDER BY id")
      .all(projectId, role, kind) as { sha: string; at: string }[];
    seen.push(...mine.flatMap((r) => (r[kind] ? [{ sha: r[kind], at: r.startedAt }] : [])));
    const order: (string | null)[] = [...new Set([...seen].sort((a, b) => a.at.localeCompare(b.at)).map((s) => s.sha))];
    const texts = new Map<string, string>([[current.sha, current.text]]);
    if (kind === "guidance") {
      const text = defaultGuidance(boot, role);
      texts.set(promptSha(text), text);
      if (!order.includes(promptSha(text))) order.unshift(promptSha(text));
    }
    if (!order.includes(current.sha)) order.push(current.sha);
    if (mine.some((r) => r[kind] === null)) order.unshift(null);
    const stored = db.prepare("SELECT text FROM prompt_versions WHERE sha = ?");
    return order.map((sha) => {
      const under = (list: (readonly [Run, number])[]) => list.filter(([run]) => run[kind] === sha);
      const distinct = (list: (readonly [Run, number])[]) => new Set(under(list).map(([, unit]) => unit)).size;
      return {
        sha,
        text: sha === null ? null : (texts.get(sha) ?? (stored.get(sha) as { text: string } | undefined)?.text ?? null),
        current: sha === current.sha,
        units: distinct(worked),
        sentBack: distinct(sentBack),
        rounds: under(sentBack).length,
        disagreements: under(disagreed).length,
        reverted: distinct(reverted),
      };
    });
  };
  return { guidance: versions("guidance"), notes: versions("notes") };
}
