import { SETTING_DOCS, SETTING_GROUPS, type SettingGroup } from "./settings-docs.js";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { EnvironmentId, ProjectId, RepoId, SettingScope } from "./domain.js";
import { parseContextWindow } from "./context-window.js";
import { now, type Db } from "./store.js";

export interface Bootstrap {
  home: string;
  skillsDir: string;
  bind: string;
  port: number;
  tokenFile: string;
  auth: boolean;
  httpsCert?: string;
  httpsKey?: string;
}

const BootstrapFile = z
  .object({
    home: z.string(),
    skills_dir: z.string(),
    bind: z.string(),
    port: z.number().int().positive(),
    token_file: z.string(),
    auth: z.union([z.boolean(), z.enum(["on", "off"])]),
    https_cert: z.string(),
    https_key: z.string(),
  })
  .partial();

export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../../../plugins/yagura", import.meta.url));

export function loadBootstrap(env: NodeJS.ProcessEnv = process.env): Bootstrap {
  const home = env.YAGURA_HOME ?? join(homedir(), ".yagura");
  const filePath = join(home, "yagura.yaml");
  const file = existsSync(filePath) ? BootstrapFile.parse(parseYaml(readFileSync(filePath, "utf8")) ?? {}) : {};
  return {
    home,
    skillsDir: env.YAGURA_SKILLS_DIR ?? file.skills_dir ?? BUNDLED_SKILLS_DIR,
    bind: env.YAGURA_BIND ?? file.bind ?? "127.0.0.1",
    port: env.YAGURA_PORT ? Number(env.YAGURA_PORT) : (file.port ?? 7300),
    tokenFile: env.YAGURA_TOKEN_FILE ?? file.token_file ?? join(home, "token"),
    auth: env.YAGURA_AUTH !== undefined ? env.YAGURA_AUTH !== "off" : file.auth !== false && file.auth !== "off",
    httpsCert: env.YAGURA_HTTPS_CERT || file.https_cert,
    httpsKey: env.YAGURA_HTTPS_KEY || file.https_key,
  };
}

const WATCHMAN_TOOLS = [
  "Skill",
  ...[
    "show",
    "logs",
    "trace",
    "gates",
    "settings",
    "git",
    "thread",
    "env values",
    "env presets",
    "env answers",
    "env actions",
    "template list",
    "project skills",
  ].map((c) => `Bash(yagura ${c}:*)`),
];

export const SETTINGS = {
  max_parallel_agents: z.number().int().positive().default(4).describe("Most agents running at once, across every project"),
  max_parallel_per_harness: z.number().int().positive().default(4).describe("Most agents running at once on one harness (claude, …)"),
  "project.max_in_flight": z.number().int().positive().default(3).describe("Most agents running at once in one project"),
  "timebox.plan_seconds": z.number().int().positive().default(900).describe("How long a planner may run before it is stopped"),
  "harness.order": z
    .array(z.string().regex(/^[a-z][a-z0-9_-]*$/))
    .nonempty()
    .refine((ids) => new Set(ids).size === ids.length, "Harness names must be unique")
    .default(["claude"])
    .describe("Ordered harness preference for project agents"),
  "harness.codex.bin": z.string().default("codex").describe("The Codex executable yagura runs"),
  "harness.codex.extra_args": z.array(z.string()).default([]).describe("Extra arguments added to every Codex run"),
  "harness.codex.sandbox_profile": z.enum(["restricted", "loopback", "full-access"]).default("restricted").describe("Codex sandbox profile for project agents"),
  "harness.claude.bin": z.string().default("claude").describe("The claude executable yagura runs"),
  "harness.claude.permission_mode": z.string().default("bypassPermissions").describe("Permission mode passed to claude"),
  "harness.claude.extra_args": z.array(z.string()).default([]).describe("Extra arguments added to every claude run"),
  "role.worker.harness": z.string().default("claude").describe("Harness that runs workers"),
  "role.worker.model": z.string().nullable().default(null).describe("Model for workers (empty: the harness default)"),
  "role.worker.model.claude": z.string().nullable().default(null).describe("Claude model for workers"),
  "role.worker.model.codex": z.string().nullable().default(null).describe("Codex model for workers"),
  "role.worker.expert_model.claude": z.string().nullable().default(null).describe("Claude expert model for workers"),
  "role.worker.expert_model.codex": z.string().nullable().default(null).describe("Codex expert model for workers"),
  "role.worker.expert_model": z
    .string()
    .nullable()
    .default(null)
    .describe("Model for a unit's worker rounds once the judge has rejected it enough times (empty: no escalation)"),
  "worker.expert_after_rejections": z.number().int().min(1).default(2).describe("Judge rejections after which a unit's worker rounds run on the expert model"),
  "role.lead.harness": z.string().default("claude").describe("Harness that runs unit leads"),
  "role.doctor.harness": z.string().default("claude").describe("Harness that runs the doctor"),
  "role.doctor.model": z.string().nullable().default(null).describe("Model for the doctor (empty: the harness default)"),
  "role.doctor.model.claude": z.string().nullable().default(null).describe("Claude model for the doctor"),
  "role.doctor.model.codex": z.string().nullable().default(null).describe("Codex model for the doctor"),
  "timebox.doctor_seconds": z.number().int().positive().default(1200).describe("How long the doctor may run on one repo"),
  "role.judge.harness": z.string().default("claude").describe("Harness that runs judges"),
  "role.judge.model": z.string().nullable().default(null).describe("Model for judges (empty: the harness default)"),
  "role.judge.model.claude": z.string().nullable().default(null).describe("Claude model for judges"),
  "role.judge.model.codex": z.string().nullable().default(null).describe("Codex model for judges"),
  "role.lead.model": z.string().nullable().default(null).describe("Model for unit leads (empty: the harness default)"),
  "role.lead.model.claude": z.string().nullable().default(null).describe("Claude model for unit leads"),
  "role.lead.model.codex": z.string().nullable().default(null).describe("Codex model for unit leads"),
  "forge.trusted_authors": z
    .array(z.string())
    .default([])
    .describe(
      "Forge logins whose word is yours: their review comments change what a unit must do without asking, their issues start work at once, and their yes on an issue approves the watchman's proposal",
    ),
  "forge.watch_issues": z
    .boolean()
    .default(false)
    .describe("Read issues opened on the repo from now on: the watchman answers each on the issue and proposes the work"),
  "issues.max_turns_per_day": z
    .number()
    .int()
    .positive()
    .default(10)
    .describe("Watchman turns one issue may start in a day; later comments wait for the next day"),
  "forge.watch_existing_issues": z
    .boolean()
    .default(false)
    .describe(
      "Also take up the open issues already on the repo (up to 1000), not only those opened from now on. Turning it on after watching has begun takes up the backlog too. Each issue's reply is paced by issues.max_repo_turns_per_day",
    ),
  "issues.max_repo_turns_per_day": z
    .number()
    .int()
    .positive()
    .default(100)
    .describe(
      "Watchman turns all of a repo's issues may start in a day together; the rest wait for the next day (set it lower, say 10, to pace a big backlog)",
    ),
  "lead.max_decisions_per_unit": z.number().int().min(1).default(4).describe("Decisions a unit's lead may make before the unit waits for the developer"),
  "judge.max_rounds": z.number().int().min(1).default(3).describe("Rounds of changes the judge may ask for in a row before the unit lead is woken"),
  "verify.upkeep_every_merges": z
    .number()
    .int()
    .min(0)
    .default(10)
    .describe(
      "Merges into a repo before a guide upkeep unit checks its verification guide against the app (0: only when a judge reports a stale page or you ask)",
    ),
  "timebox.judge_seconds": z.number().int().positive().default(1200).describe("How long a judge may run before it is stopped"),
  "role.planner.harness": z.string().default("claude").describe("Harness that runs planners"),
  "role.planner.model": z.string().nullable().default(null).describe("Model for planners (empty: the harness default)"),
  "role.planner.model.claude": z.string().nullable().default(null).describe("Claude model for planners"),
  "role.planner.model.codex": z.string().nullable().default(null).describe("Codex model for planners"),
  "role.watchman.harness": z.string().default("claude").describe("Harness that runs the watchman"),
  "role.watchman.model": z.string().nullable().default(null).describe("Model for the watchman (empty: the harness default)"),
  "role.watchman.model.claude": z.string().nullable().default(null).describe("Claude model for the watchman"),
  "role.watchman.model.codex": z.string().nullable().default(null).describe("Codex model for the watchman"),
  "timebox.watchman_seconds": z.number().int().positive().default(900).describe("How long one watchman turn may run"),
  "watchman.context_tokens": z.number().int().min(4000).default(40000).describe("Size budget for the watchman's brief"),
  "watchman.session_roll_tokens": z
    .number()
    .int()
    .min(10000)
    .default(150000)
    .describe("Start a new watchman session once a turn's context passes this many tokens"),
  "harness.claude.watchman_permission_mode": z
    .string()
    .default("dontAsk")
    .describe("Permission mode for the watchman: dontAsk refuses every tool call watchman.allowed_tools does not name"),
  "watchman.allowed_tools": z
    .array(z.string().min(1))
    .default(WATCHMAN_TOOLS)
    .describe("Tools the watchman may use beyond reading its thread's and linked projects' files; the CLI refuses agents' writes regardless"),
  "timebox.work_seconds": z.number().int().positive().default(1800).describe("How long a worker may run before it is stopped"),
  "skills.scaffold": z.array(z.string().min(1)).default([]).describe("Skills a scaffold unit (a new project's skeleton) must load"),
  "skills.work": z.array(z.string().min(1)).default([]).describe("Skills every worker must load"),
  "retro.watch_minutes": z
    .number()
    .int()
    .min(0)
    .default(60)
    .describe("Minutes to watch trunk after a unit lands: its CI on the forge, and anyone reverting it (0: off)"),
  "project.auto_revert": z.boolean().default(false).describe("When trunk CI breaks after a landing, revert the change instead of fixing forward"),
  "project.budget_hours": z
    .number()
    .positive()
    .nullable()
    .default(null)
    .describe("Wall-clock hours for the project: at 70% no new work starts and verified work lands; at 100% it stops (empty: no limit)"),
  "project.budget_usd": z
    .number()
    .positive()
    .nullable()
    .default(null)
    .describe("Dollars the project's agents may spend: once spent, nothing new starts and running agents finish (empty: no limit)"),
  "project.reference_repos": z.array(z.string().min(1)).default([]).describe("Registered repos that already do it right; workers get a read-only checkout"),
  "work.resume_on_rejection": z.boolean().default(true).describe("After a rejection, resume the worker's own session with the findings"),
  "work.resume_max_context": z
    .number()
    .gt(0)
    .max(1)
    .default(0.6)
    .describe("Start fresh instead when the rejected session used more than this share of its context window"),
  "model.context_windows": z
    .array(z.string().refine((e) => parseContextWindow(e) !== null, "use pattern=tokens, e.g. my-model-*=500000"))
    .default([])
    .describe("Context window sizes by model: pattern=tokens, * matches any text. A model matching none is guessed: 1M if its name has 1m, else 200k"),
  max_attempts: z.number().int().positive().default(2).describe("Tries a unit gets before it blocks"),
  "git.author_name": z.string().default("yagura").describe("Author name on landed commits"),
  "git.author_email": z.string().default("yagura@localhost").describe("Author email on landed commits"),
  "git.branch_prefix": z.string().default("yagura").describe("Prefix for unit branches"),
  "yagura.url": z.string().url().nullable().default(null).describe("Dashboard URL linked from pull request descriptions and merge commits"),
  "yagura.link_in_commits": z.boolean().default(true).describe("Put the dashboard link in merge commit messages too, not only in pull request descriptions"),
  "landing.changelog_trailer": z.boolean().default(false).describe("End each landed commit message with a Changelog: <category> trailer"),
  "method.enforce_required_skills": z.boolean().default(true).describe("Reject work that skipped a required skill"),
  "lease.keep": z.enum(["never", "failed", "always"]).default("never").describe("Keep what a verification deployed afterwards"),
  "lease.keep_hours": z.number().positive().default(2).describe("Hours a kept namespace or slot lives before it is deleted"),
  "gates.timeout_hours": z.number().positive().nullable().default(24).describe("Hours before an unanswered question takes its default (empty: never)"),
  "evidence.keep_days": z
    .number()
    .int()
    .positive()
    .nullable()
    .default(null)
    .describe("Days after a unit is merged or dropped before the files its runs saved are deleted (empty: keep them until you clean up)"),
  "forge.repo": z.string().nullable().default(null).describe("The repo on the forge as [host/]owner/name (empty: read from the repo URL)"),
  "forge.gh_bin": z.string().default("gh").describe("The gh CLI yagura runs for GitHub"),
  "forge.glab_bin": z.string().default("glab").describe("The glab CLI yagura runs for GitLab"),
  "forge.glab_hosts": z.array(z.string().min(1)).default([]).describe("GitLab hosts: a repo registered from one of them lands through merge requests"),
  "forge.poll_seconds": z.number().int().positive().default(30).describe("How often an open pull request is checked"),
  "forge.timeout_seconds": z
    .number()
    .int()
    .positive()
    .default(120)
    .describe("How long one gh or glab call may take before yagura gives up on it and tries again on the next check"),
} satisfies Record<string, z.ZodTypeAny>;

export type SettingKey = keyof typeof SETTINGS;
export type OverrideScope = Exclude<SettingScope, "global">;

const P: readonly OverrideScope[] = ["project"];
const PR: readonly OverrideScope[] = ["project", "repo"];
const PRE: readonly OverrideScope[] = ["project", "repo", "environment"];
const PE: readonly OverrideScope[] = ["project", "environment"];
const R: readonly OverrideScope[] = ["repo"];

// The layers each setting is read at; an override anywhere else would never take effect.
export const SETTING_LAYERS: Record<SettingKey, readonly OverrideScope[]> = {
  max_parallel_agents: [],
  max_parallel_per_harness: [],
  "project.max_in_flight": P,
  "timebox.plan_seconds": P,
  "harness.order": P,
  "harness.codex.bin": P,
  "harness.codex.extra_args": P,
  "harness.codex.sandbox_profile": P,
  "harness.claude.bin": P,
  "harness.claude.permission_mode": P,
  "harness.claude.extra_args": P,
  "role.worker.harness": PR,
  "role.worker.model": PR,
  "role.worker.model.claude": PR,
  "role.worker.model.codex": PR,
  "role.worker.expert_model.claude": PR,
  "role.worker.expert_model.codex": PR,
  "role.worker.expert_model": PR,
  "worker.expert_after_rejections": PR,
  "role.lead.harness": PR,
  "role.doctor.harness": PE,
  "role.doctor.model": PE,
  "role.doctor.model.claude": PE,
  "role.doctor.model.codex": PE,
  "timebox.doctor_seconds": PE,
  "role.lead.model": PR,
  "role.lead.model.claude": PR,
  "role.lead.model.codex": PR,
  "role.judge.harness": PR,
  "role.judge.model": PR,
  "role.judge.model.claude": PR,
  "role.judge.model.codex": PR,
  "judge.max_rounds": PR,
  "verify.upkeep_every_merges": R,
  "timebox.judge_seconds": PRE,
  "forge.trusted_authors": PR,
  "forge.watch_issues": R,
  "issues.max_turns_per_day": R,
  "forge.watch_existing_issues": R,
  "issues.max_repo_turns_per_day": R,
  "lead.max_decisions_per_unit": PR,
  "role.planner.harness": P,
  "role.planner.model": P,
  "role.planner.model.claude": P,
  "role.planner.model.codex": P,
  "role.watchman.harness": [],
  "role.watchman.model": [],
  "role.watchman.model.claude": [],
  "role.watchman.model.codex": [],
  "timebox.watchman_seconds": [],
  "watchman.context_tokens": [],
  "watchman.session_roll_tokens": [],
  "harness.claude.watchman_permission_mode": [],
  "watchman.allowed_tools": [],
  "timebox.work_seconds": PR,
  "work.resume_on_rejection": PR,
  "skills.scaffold": PRE,
  "skills.work": PRE,
  "retro.watch_minutes": PR,
  "project.auto_revert": P,
  "project.reference_repos": P,
  "project.budget_hours": P,
  "project.budget_usd": P,
  "work.resume_max_context": PR,
  "model.context_windows": PR,
  max_attempts: PR,
  "git.author_name": PR,
  "git.author_email": PR,
  "git.branch_prefix": PR,
  "yagura.url": PR,
  "yagura.link_in_commits": PR,
  "landing.changelog_trailer": PR,
  "method.enforce_required_skills": PR,
  "gates.timeout_hours": P,
  "lease.keep": PE,
  "lease.keep_hours": PE,
  "evidence.keep_days": P,
  "forge.repo": R,
  "forge.gh_bin": [],
  "forge.glab_bin": [],
  "forge.glab_hosts": [],
  "forge.poll_seconds": [],
  "forge.timeout_seconds": [],
};
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTINGS)[K]>;
export type SettingSource = SettingScope | "default";

export interface SettingsContext {
  environmentId?: EnvironmentId | null;
  repoId?: RepoId | null;
  projectId?: ProjectId | null;
}

export class UnknownSetting extends Error {}
export class SettingNotLayered extends Error {}

function checkLayer(key: string, scope: SettingScope): void {
  schemaFor(key);
  if (scope === "global") return;
  const layers = SETTING_LAYERS[key as SettingKey];
  if (!layers.includes(scope))
    throw new SettingNotLayered(
      `${key} cannot be set per ${scope}; ${layers.length ? `it can be set globally or per ${layers.join(" or ")}` : "it is global only"}`,
    );
}

function schemaFor(key: string): z.ZodTypeAny {
  const schema = (SETTINGS as Record<string, z.ZodTypeAny>)[key];
  if (!schema) throw new UnknownSetting(`unknown setting ${key}`);
  return schema;
}

// The daemon may run with a different PATH than the shell that sets this, so a bare command name is saved as the path it has here.
function absoluteBin(name: string): string {
  if (name.includes("/")) return name;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(`${name} is not on PATH here, so the daemon could not run it. Give the full path to it.`);
}

export function setSetting(db: Db, scope: SettingScope, scopeId: string, key: string, value: unknown): void {
  checkLayer(key, scope);
  const checked = (key === "harness.claude.bin" || key === "harness.codex.bin") && typeof value === "string" && value !== "" ? absoluteBin(value) : value;
  const parsed = schemaFor(key).parse(checked);
  db.prepare(
    `INSERT INTO settings (scope, scope_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (scope, scope_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(scope, scope === "global" ? "" : scopeId, key, JSON.stringify(parsed), now());
}

export function resolveSetting<K extends SettingKey>(db: Db, key: K, ctx: SettingsContext = {}): { value: SettingValue<K>; source: SettingSource } {
  const layers: [SettingScope, string | null | undefined][] = [
    ["project", ctx.projectId],
    ["repo", ctx.repoId],
    ["environment", ctx.environmentId],
    ["global", ""],
  ];
  const get = db.prepare("SELECT value_json FROM settings WHERE scope = ? AND scope_id = ? AND key = ?");
  for (const [scope, id] of layers) {
    if (id === null || id === undefined) continue;
    const row = get.get(scope, id, key) as { value_json: string } | undefined;
    if (row) return { value: schemaFor(key).parse(JSON.parse(row.value_json)), source: scope };
  }
  return { value: schemaFor(key).parse(undefined), source: "default" };
}

export function effectiveSettings(db: Db, ctx: SettingsContext = {}): Record<SettingKey, { value: unknown; source: SettingSource }> {
  return Object.fromEntries((Object.keys(SETTINGS) as SettingKey[]).map((k) => [k, resolveSetting(db, k, ctx)])) as Record<
    SettingKey,
    { value: unknown; source: SettingSource }
  >;
}

export function clearSetting(db: Db, scope: SettingScope, scopeId: string, key: string): boolean {
  schemaFor(key);
  return db.prepare("DELETE FROM settings WHERE scope = ? AND scope_id = ? AND key = ?").run(scope, scope === "global" ? "" : scopeId, key).changes > 0;
}

export interface SettingInfo {
  key: SettingKey;
  value: unknown;
  source: SettingSource;
  default: unknown;
  description: string;
  layers: readonly OverrideScope[];
  group: SettingGroup;
  title: string;
  help: string;
  example?: string;
  emptyMeans?: string;
  // What the setting is without this layer: the global value, or the default. Only set when asked for one layer.
  inherited?: unknown;
  advanced?: true;
  lines?: true;
  options?: readonly string[];
}

export function describeSettings(db: Db, ctx: SettingsContext = {}, scope: OverrideScope | null = null): SettingInfo[] {
  const written = Object.keys(SETTING_DOCS);
  const order = (key: SettingKey) => SETTING_GROUPS.indexOf(SETTING_DOCS[key].group) * 1000 + written.indexOf(key);
  return (Object.keys(SETTINGS) as SettingKey[])
    .filter((key) => !scope || SETTING_LAYERS[key].includes(scope))
    .sort((a, b) => order(a) - order(b))
    .map((key) => ({
      key,
      ...resolveSetting(db, key, ctx),
      default: SETTINGS[key].parse(undefined),
      description: SETTINGS[key].description ?? "",
      layers: SETTING_LAYERS[key],
      ...(scope ? { inherited: resolveSetting(db, key, {}).value } : {}),
      ...SETTING_DOCS[key],
    }));
}

type ScopedValues = Record<string, Record<string, unknown>>;
export interface SettingsFile {
  global?: Record<string, unknown>;
  environment?: ScopedValues;
  repo?: ScopedValues;
  project?: ScopedValues;
}

export function exportSettings(db: Db): string {
  const rows = db.prepare("SELECT scope, scope_id, key, value_json FROM settings ORDER BY scope, scope_id, key").all() as {
    scope: SettingScope;
    scope_id: string;
    key: string;
    value_json: string;
  }[];
  const out: SettingsFile = {};
  for (const r of rows) {
    const value = JSON.parse(r.value_json);
    if (r.scope === "global") (out.global ??= {})[r.key] = value;
    else ((out[r.scope] ??= {})[r.scope_id] ??= {})[r.key] = value;
  }
  return stringifyYaml(out);
}

export class SettingsImportInvalid extends Error {}

export function importSettings(db: Db, text: string): number {
  let doc: unknown;
  try {
    doc = parseYaml(text) ?? {};
  } catch (e) {
    throw new SettingsImportInvalid(`not valid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  const values = z.record(z.unknown());
  const parsed = z
    .object({ global: values.optional(), environment: z.record(values).optional(), repo: z.record(values).optional(), project: z.record(values).optional() })
    .strict()
    .safeParse(doc);
  if (!parsed.success) throw new SettingsImportInvalid(parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "));
  const writes: [SettingScope, string, string, unknown][] = [];
  for (const [key, value] of Object.entries(parsed.data.global ?? {})) writes.push(["global", "", key, value]);
  for (const scope of ["environment", "repo", "project"] as const)
    for (const [id, entries] of Object.entries(parsed.data[scope] ?? {}))
      for (const [key, value] of Object.entries(entries)) writes.push([scope, id, key, value]);
  for (const [scope, id, key, value] of writes) {
    const schema = (SETTINGS as Record<string, z.ZodTypeAny>)[key];
    const where = scope === "global" ? `global.${key}` : `${scope}.${id}.${key}`;
    if (!schema) throw new SettingsImportInvalid(`${where}: unknown setting`);
    try {
      checkLayer(key, scope);
    } catch (e) {
      throw new SettingsImportInvalid(`${where}: ${(e as Error).message}`);
    }
    const check = schema.safeParse(value);
    if (!check.success) throw new SettingsImportInvalid(`${where}: ${check.error.issues.map((i) => i.message).join("; ")}`);
  }
  db.transaction(() => {
    for (const [scope, id, key, value] of writes) setSetting(db, scope, id, key, value);
  })();
  return writes.length;
}
