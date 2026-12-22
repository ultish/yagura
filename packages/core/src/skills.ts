import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveSetting, type Bootstrap } from "./config.js";
import { harnessPolicy } from "./harness/policy.js";
import type { ProjectId, Role, Unit } from "./domain.js";
import { getProject, projectRepos, type Db } from "./store.js";

export const SKILL_PURPOSES = ["scaffold", "work"] as const;
export type SkillPurpose = (typeof SKILL_PURPOSES)[number];

export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env) => env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

// Skill folders are often symlinks into another checkout, so an entry counts when its SKILL.md resolves.
const skillNames = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, "SKILL.md"))) : []);

function installedClaudePlugins(claude: string) {
  const manifest = join(claude, "plugins", "installed_plugins.json");
  if (!existsSync(manifest)) return [];
  const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { plugins?: Record<string, { installPath: string }[]> };
  return Object.entries(parsed.plugins ?? {}).flatMap(([id, installs]) => installs.map(({ installPath }) => ({ name: id.split("@")[0]!, path: installPath })));
}

export function installedSkills(boot: Bootstrap, claude = claudeConfigDir()): Set<string> {
  const names = new Set<string>(skillNames(join(claude, "skills")));
  for (const plugin of [...installedClaudePlugins(claude), { name: "yagura", path: boot.skillsDir }]) {
    for (const name of skillNames(join(plugin.path, "skills"))) names.add(`${plugin.name}:${name}`);
  }
  return names;
}

export function codexSkillFiles(refs: readonly string[], yaguraDirs: readonly string[], claude = claudeConfigDir(), projectCwd?: string) {
  if (!refs.length) return [];
  const plugins = installedClaudePlugins(claude);
  return refs.flatMap((ref) => {
    const [plugin, name = plugin!] = ref.split(":");
    if (!name || !/^[\w-]+$/.test(name)) return [];
    const roots = [
      ...(plugin === "yagura" ? yaguraDirs : []),
      ...(projectCwd ? [join(projectCwd, ".agents"), join(projectCwd, ".claude")] : []),
      process.env.CODEX_HOME ?? join(homedir(), ".codex"),
      join(homedir(), ".agents"),
      ...plugins.filter((p) => p.name === plugin || !ref.includes(":")).map((p) => p.path),
      claude,
    ];
    const file = roots.map((root) => join(root, "skills", name, "SKILL.md")).find(existsSync);
    return file ? [{ ref, file }] : [];
  });
}

export const isInstalled = (installed: Set<string>, skill: string) =>
  installed.has(skill) || (!skill.includes(":") && [...installed].some((n) => n.slice(n.indexOf(":") + 1) === skill));

// The project skills a session must load, on top of the role's own required skills.
export function requiredProjectSkills(db: Db, unit: Pick<Unit, "projectId" | "repoId" | "type" | "scaffold" | "playbook">): string[] {
  const at = { projectId: unit.projectId, repoId: unit.repoId ?? undefined, environmentId: getProject(db, unit.projectId).environmentId };
  const purpose: SkillPurpose = unit.scaffold ? "scaffold" : "work";
  const skills = resolveSetting(db, `skills.${purpose}`, at).value;
  return unit.playbook === "guide-upkeep" ? [...skills, "pstack:maintain-verification-skill"] : skills;
}

export interface SkillCheck {
  skill: string;
  purposes: SkillPurpose[];
  repos: string[];
  installed: boolean;
}

export function projectSkillChecks(db: Db, boot: Bootstrap, projectId: ProjectId, claudeDir?: string): SkillCheck[] {
  const found = new Map<string, SkillCheck>();
  for (const repoId of projectRepos(db, projectId).map((r) => r.id))
    for (const purpose of SKILL_PURPOSES)
      for (const skill of resolveSetting(db, `skills.${purpose}`, { projectId, repoId, environmentId: getProject(db, projectId).environmentId }).value) {
        const c = found.get(skill) ?? { skill, purposes: [], repos: [], installed: false };
        if (!c.purposes.includes(purpose)) c.purposes.push(purpose);
        if (!c.repos.includes(repoId)) c.repos.push(repoId);
        found.set(skill, c);
      }
  if (!found.size) return [];
  const installed = installedSkills(boot, claudeDir);
  const codex = new Set(
    harnessPolicy(db, "worker", { projectId }).ids.includes("codex")
      ? codexSkillFiles([...found.keys()], [boot.skillsDir], claudeDir).map(({ ref }) => ref)
      : [],
  );
  return [...found.values()].map((c) => ({ ...c, installed: isInstalled(installed, c.skill) || codex.has(c.skill) }));
}

export function skillMethod(skills: string[], supplied = false): string {
  if (!skills.length) return "";
  return supplied
    ? ` Then read and follow these project skills before you change anything: ${skills.join(", ")}.`
    : ` Then load these project skills with the Skill tool before you change anything, and follow them: ${skills.join(", ")}.`;
}

export const REQUIRED_SKILLS: Partial<Record<Role | "doctor", readonly string[]>> = {
  worker: ["yagura:yagura-worker", "pstack:poteto-mode", "pstack:principle-prove-it-works", "pstack:principle-test-behavior-not-implementation"],
  planner: ["yagura:yagura-planner"],
  judge: ["yagura:yagura-judge"],
  lead: ["yagura:yagura-unit-lead"],
  watchman: ["yagura:yagura-watchman"],
  doctor: ["yagura:yagura-doctor"],
};

// A required skill whose plugin the session never reported at start could not have been loaded: the plugin is not installed where the agent runs.
export function unavailableSkills(missing: readonly string[], plugins: Record<string, string>): string[] {
  if (!Object.keys(plugins).length) return [];
  return missing.filter((s) => s.includes(":") && !(s.slice(0, s.indexOf(":")) in plugins));
}

export function missingSkills(role: Role | "doctor", loaded: readonly string[], project: readonly string[] = []): string[] {
  const bare = (s: string) => s.slice(s.indexOf(":") + 1);
  return [...(REQUIRED_SKILLS[role] ?? []), ...project].filter((req) => !loaded.some((l) => l === req || bare(l) === bare(req)));
}
