import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { exportSettings, importSettings, setSetting, type Bootstrap } from "./config.js";
import { LAND_ROUTES, type ProjectId, type RepoId } from "./domain.js";
import { registerRepo, requireBranch, resolveSource } from "./repos.js";
import { chooseRoute } from "./route.js";
import { getSpec, writeSpec } from "./spec.js";
import { addProject, listProjects, listRepos, projectRepos, setProjectTarget, type Db } from "./store.js";

export class DefinitionsInvalid extends Error {}

const SKILL_KEYS = ["scaffold", "work"] as const;

const RepoEntry = z
  .object({ id: z.string().min(1), url: z.string().min(1), forge: z.enum(["gh", "glab"]).optional(), land: z.literal("push").optional() })
  .strict();
const ProjectEntry = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    goal: z.string().min(1),
    predicate: z.string().min(1),
    standing: z.boolean().default(false),
    repos: z.array(z.string().min(1)).min(1),
    targets: z.record(z.string().min(1)).optional(),
    merge: z.enum(["auto", "human"]).default("human"),
    land: z.enum(LAND_ROUTES).optional(),
    spec: z.string().optional(),
    skills: z
      .object({ scaffold: z.array(z.string().min(1)).optional(), work: z.array(z.string().min(1)).optional() })
      .strict()
      .optional(),
  })
  .strict();
const File = z.object({ settings: z.unknown().optional(), repos: z.array(RepoEntry).default([]), projects: z.array(ProjectEntry).default([]) }).strict();

export function exportDefinitions(db: Db): string {
  const settings = parseYaml(exportSettings(db)) ?? {};
  const skillRows = db
    .prepare("SELECT scope_id, key, value_json FROM settings WHERE scope = 'project' AND key IN ('skills.scaffold', 'skills.work')")
    .all() as { scope_id: string; key: string; value_json: string }[];
  const repos = listRepos(db).map((r) => ({
    id: r.id,
    url: r.url,
    ...(r.forge !== "none" ? { forge: r.forge } : r.pushConfirmed ? { land: "push" } : {}),
  }));
  const projects = listProjects(db).map((p) => {
    const skills: Record<string, unknown> = {};
    for (const row of skillRows) if (row.scope_id === p.id) skills[row.key.slice("skills.".length)] = JSON.parse(row.value_json);
    const spec = getSpec(db, p.id);
    const repos = projectRepos(db, p.id);
    const targets = Object.fromEntries(repos.flatMap((r) => (r.target ? [[r.id, r.target]] : [])));
    return {
      id: p.id,
      ...(p.name !== p.id ? { name: p.name } : {}),
      goal: p.goal,
      predicate: p.predicate,
      standing: p.standing,
      repos: repos.map((r) => r.id),
      ...(Object.keys(targets).length ? { targets } : {}),
      merge: p.mergePolicy,
      ...(p.land ? { land: p.land } : {}),
      ...(spec ? { spec: spec.text } : {}),
      ...(Object.keys(skills).length ? { skills } : {}),
    };
  });
  return stringifyYaml({ settings, repos, projects });
}

export interface ImportReport {
  settingsSet: number;
  reposAdded: string[];
  projectsAdded: string[];
  skipped: string[];
}

export async function importDefinitions(ctx: { db: Db; boot: Bootstrap }, text: string): Promise<ImportReport> {
  const { db } = ctx;
  let doc: unknown;
  try {
    doc = parseYaml(text) ?? {};
  } catch (e) {
    throw new DefinitionsInvalid(`not valid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = File.safeParse(doc);
  if (!parsed.success) throw new DefinitionsInvalid(parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "));
  const file = parsed.data;
  const have = listRepos(db);
  const report: ImportReport = { settingsSet: 0, reposAdded: [], projectsAdded: [], skipped: [] };

  const toAdd = file.repos.filter((r) => {
    const taken = have.some((h) => h.id === r.id || h.url === resolveSource(r.url));
    if (taken) report.skipped.push(`repo ${r.id}: already registered`);
    return !taken;
  });
  const willHave = new Set([...have.map((h) => h.id as string), ...toAdd.map((r) => r.id)]);
  for (const p of file.projects)
    for (const r of p.repos) if (!willHave.has(r)) throw new DefinitionsInvalid(`project ${p.id}: repo ${r} is neither in the file nor registered`);
  for (const r of toAdd) chooseRoute(db, resolveSource(r.url), r);
  for (const p of file.projects) {
    if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(p.id)) continue;
    for (const [repo, branch] of Object.entries(p.targets ?? {})) {
      if (!p.repos.includes(repo)) throw new DefinitionsInvalid(`project ${p.id}: targets names ${repo}, which is not one of its repos`);
      const url = have.find((h) => h.id === repo)?.url ?? resolveSource(toAdd.find((r) => r.id === repo)!.url);
      await requireBranch(repo, url, branch);
    }
  }

  if (file.settings !== undefined) report.settingsSet = importSettings(db, stringifyYaml(file.settings ?? {}));
  for (const r of toAdd) {
    await registerRepo(ctx, { source: r.url, id: r.id, forge: r.forge, land: r.land });
    report.reposAdded.push(r.id);
  }
  for (const p of file.projects) {
    if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(p.id)) {
      report.skipped.push(`project ${p.id}: already exists`);
      continue;
    }
    addProject(db, {
      id: p.id,
      name: p.name ?? p.id,
      goal: p.goal,
      predicate: p.predicate,
      repos: p.repos as RepoId[],
      standing: p.standing,
      mergePolicy: p.merge,
      land: p.land,
    });
    for (const [repo, branch] of Object.entries(p.targets ?? {})) setProjectTarget(db, p.id as ProjectId, repo as RepoId, branch);
    if (p.spec !== undefined) writeSpec(db, p.id, p.spec, "import");
    for (const k of SKILL_KEYS) if (p.skills?.[k]) setSetting(db, "project", p.id as ProjectId, `skills.${k}`, p.skills[k]);
    report.projectsAdded.push(p.id);
  }
  return report;
}
