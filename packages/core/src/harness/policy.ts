import { resolveSetting, type SettingKey, type SettingsContext } from "../config.js";
import { activeHold } from "../limits.js";
import type { Db } from "../store.js";

export type ProjectAgent = "planner" | "worker" | "judge" | "lead" | "doctor" | "watchman";
type ModelAgent = ProjectAgent;
type ModelHarness = "claude" | "codex";
type ModelKind = "model" | "expert_model";

const MODEL_SETTINGS: Partial<Record<ModelAgent, Partial<Record<ModelKind, Partial<Record<ModelHarness, SettingKey>>>>>> = {
  planner: { model: { claude: "role.planner.model.claude", codex: "role.planner.model.codex" } },
  worker: {
    model: { claude: "role.worker.model.claude", codex: "role.worker.model.codex" },
    expert_model: { claude: "role.worker.expert_model.claude", codex: "role.worker.expert_model.codex" },
  },
  judge: { model: { claude: "role.judge.model.claude", codex: "role.judge.model.codex" } },
  lead: { model: { claude: "role.lead.model.claude", codex: "role.lead.model.codex" } },
  doctor: { model: { claude: "role.doctor.model.claude", codex: "role.doctor.model.codex" } },
  watchman: { model: { claude: "role.watchman.model.claude", codex: "role.watchman.model.codex" } },
};

export function harnessPolicy(db: Db, role: ProjectAgent, context: SettingsContext) {
  const order = resolveSetting(db, "harness.order", context);
  const legacy = resolveSetting(db, `role.${role}.harness`, context);
  const ids: readonly string[] = order.source === "default" ? [legacy.value] : order.value;
  return { ids, modelHarness: legacy.value, context };
}

export type HarnessPolicy = ReturnType<typeof harnessPolicy>;

export function modelForHarness(
  db: Db,
  role: string,
  harness: string,
  context: SettingsContext,
  legacyModel: string | null,
  legacyHarness: string,
  kind: ModelKind = "model",
): string | null {
  const keys = MODEL_SETTINGS[role as ModelAgent];
  const harnessKey = keys?.[kind]?.[harness as ModelHarness];
  if (harnessKey) {
    const configured = resolveSetting(db, harnessKey, context);
    if (configured.source !== "default") return typeof configured.value === "string" ? configured.value : null;
  }
  if (kind === "expert_model") {
    const baseKey = keys?.model?.[harness as ModelHarness];
    if (baseKey) {
      const configured = resolveSetting(db, baseKey, context);
      if (configured.source !== "default") return typeof configured.value === "string" ? configured.value : null;
    }
  }
  return harness === legacyHarness ? legacyModel : null;
}

export function preferredHarness(db: Db, policy: HarnessPolicy): string {
  return policy.ids.find((id) => !activeHold(db, id)) ?? policy.ids[0]!;
}

// A fallback already owns its global and project slot, so only the destination harness needs room.
export function harnessHasRoom(db: Db, harness: string): boolean {
  const count = db
    .prepare(
      `SELECT
    (SELECT COUNT(*) FROM attempts WHERE state = 'running' AND harness = ?) +
    (SELECT COUNT(*) FROM doctor_runs WHERE state = 'running' AND harness = ?) +
    (SELECT COUNT(*) FROM prompt_reviews WHERE state = 'running' AND harness = ?) AS n`,
    )
    .get(harness, harness, harness) as { n: number };
  return count.n < resolveSetting(db, "max_parallel_per_harness").value;
}
