import { existsSync, readFileSync } from "node:fs";
import type { Bootstrap } from "./config.js";
import { isBuild, type ProjectId } from "./domain.js";
import { layout } from "./paths.js";
import { readiness } from "./schedule.js";
import { listDisagreements } from "./disagreements.js";
import { getProject, getScopeChange, getUnit, listAttempts, listDeps, listGates, listProjects, listUnits, projectRepos, unitName, type Db } from "./store.js";
import { attemptAccount } from "./finish.js";

const HANDOFF_LIMIT = 3000;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

const MERGED_SHOWN = 8;

// What a planner can name in `after` outside its own project.
export function otherProjectsUnits(db: Db, projectId: ProjectId): string[] {
  return listProjects(db)
    .filter((p) => p.id !== projectId)
    .flatMap((p) => {
      const units = listUnits(db, p.id).filter((u) => isBuild(u) && u.state !== "dropped");
      const shown = new Set(units.filter((u) => u.state === "merged").slice(-MERGED_SHOWN));
      return units
        .filter((u) => u.state !== "merged" || shown.has(u))
        .map((u) => `${p.id}/U${u.seq} [${u.state}, project ${p.state}] ${u.repoId}: ${cell(u.title)}`);
    });
}

export function generateStatus(db: Db, boot: Bootstrap, projectId: ProjectId, sinceEventId: number): string {
  const project = getProject(db, projectId);
  const units = listUnits(db, projectId);
  const deps = listDeps(db, projectId);
  const bySeq = new Map(units.map((u) => [u.id, u.seq]));
  const r = readiness(db, projectId);
  const waiting = new Map(r.waiting.map((w) => [w.unit.id, w.reason]));
  const paths = layout(boot);

  const rows = units.map((u) => {
    const attempts = listAttempts(db, u.id);
    const last = attempts.at(-1);
    const outcome = last ? [last.state, last.handoffStatus, last.failureMode].filter(Boolean).join(" ") : "-";
    const d = deps
      .filter((x) => x.unitId === u.id)
      .map((x) => unitName(getUnit(db, x.dependsOn), projectId))
      .join(", ");
    return `| U${u.seq} | ${u.type} | ${u.state}${waiting.has(u.id) ? ` (${waiting.get(u.id)})` : ""} | ${u.repoId ?? "-"} | ${cell(u.title)} | ${d || "-"} | ${attempts.length}/${u.maxAttempts} | ${outcome} |`;
  });

  const notes = units.filter((u) => u.notes.length).map((u) => `- U${u.seq}: ${u.notes.map(cell).join(" / ")}`);
  const gates = listGates(db, projectId, "open").map(
    (g) => `- gate ${g.id} (${g.kind}${g.unitId ? `, U${bySeq.get(g.unitId)}` : ""}): ${g.question} [${g.options.join(" | ")}]`,
  );

  const gateQuestions = new Map(listGates(db, projectId).map((g) => [g.id, g.question]));
  const events = db
    .prepare(
      `SELECT id, type, unit_id, data_json FROM events WHERE project_id = ? AND id > ?
       AND type IN ('unit.state', 'attempt.method_miss', 'plan.rejected', 'gate.answered', 'gate.cancelled', 'unit.note', 'lead.replan', 'scope.agreed')
       ORDER BY id`,
    )
    .all(projectId, sinceEventId) as { id: number; type: string; unit_id: number | null; data_json: string }[];
  const interesting = events
    .map((e) => {
      const d = JSON.parse(e.data_json) as Record<string, unknown>;
      const u = e.unit_id ? `U${bySeq.get(e.unit_id as never)}` : "";
      if (e.type === "unit.state") {
        if (!["judging", "ready", "merged", "stuck", "dropped"].includes(String(d.to))) return null;
        const why = d.reason ? `: ${typeof d.reason === "string" ? d.reason : JSON.stringify(d.reason)}` : "";
        return `- ${u} ${d.from} → ${d.to}${why}`;
      }
      if (e.type === "attempt.method_miss") return `- ${u} ${d.role} skipped required skills: ${(d.missing as string[]).join(", ")}`;
      if (e.type === "plan.rejected") return `- your previous plan delta was rejected: ${d.reason}`;
      if (e.type === "gate.answered") return `- gate ${d.gate} answered: ${d.answer}`;
      if (e.type === "gate.cancelled")
        return d.by === "developer" ? `- gate ${d.gate} dismissed by the developer without an answer: ${gateQuestions.get(Number(d.gate)) ?? d.kind}` : null;
      if (e.type === "unit.note") return `- ${u} note: ${d.note}`;
      if (e.type === "scope.agreed") {
        const change = getScopeChange(db, Number(d.change));
        return `- SCOPE CHANGE ${change.id}: the developer agreed to narrow ${u}. Its acceptance now reads:\n${change.next.map((k, i) => `    ${i + 1}. ${k.text}`).join("\n")}\n  Dropped, each needs an owner in your plan's scope[] (change ${change.id}):\n${change.dropped.map((x) => `    outcome ${x.n}: ${x.outcome}`).join("\n") || "    (none: only reworded; cover it with an empty covers list)"}\n  The unit lead's reason: ${change.reason}`;
      }
      if (e.type === "lead.replan") return `- ${u}'s unit lead asks you to change the plan: ${d.reason}${d.note ? `. ${d.note}` : ""}`;
      return null;
    })
    .filter(Boolean);

  const changed = new Set(events.filter((e) => e.type === "unit.state").map((e) => e.unit_id));
  const handoffs = units
    .filter((u) => changed.has(u.id))
    .map((u) => {
      const last = listAttempts(db, u.id)
        .filter((a) => a.endedAt)
        .at(-1);
      const text = last ? attemptAccount(db, last.id, paths.handoff(projectId, u.seq, last.n)) : null;
      if (!text) return null;
      return `### U${u.seq} attempt ${last!.n} (${u.type})\n${text.length > HANDOFF_LIMIT ? `${text.slice(0, HANDOFF_LIMIT)}\n… (truncated)` : text}`;
    })
    .filter(Boolean);

  return `# ${project.id} status

- goal: ${project.goal}
- predicate: ${project.predicate}
- merge: ${project.mergePolicy} · state: ${project.state}${project.andonReason ? ` · ANDON: ${project.andonReason}` : ""}
- repos: ${projectRepos(db, projectId)
    .map((repo) => (repo.target ? `${repo.id} (target branch ${repo.target}; default ${repo.defaultBranch})` : `${repo.id} (${repo.defaultBranch})`))
    .join(", ")}

## Units
| unit | type | state | repo | goal | after | attempts | last attempt |
|---|---|---|---|---|---|---|---|
${rows.join("\n") || "| (none yet) ||||||||"}

## Notes carried on units
${notes.join("\n") || "(none)"}

## Open gates
${gates.join("\n") || "(none)"}

## The developer disagrees (each needs a unit that fixes it forward; set "disagreement" on that unit)
${
  listDisagreements(db, { projectId, state: "open" })
    .map((d) => `- D${d.id} on U${getUnit(db, d.unitId).seq}, about ${d.about}: ${d.reason}`)
    .join("\n") || "(none)"
}

## Since the last plan
${interesting.join("\n") || "(nothing new)"}

## Latest handoffs since the last plan
${handoffs.join("\n\n") || "(none)"}
`;
}
