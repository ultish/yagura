import { resolveSetting, type SettingsContext } from "../config.js";
import { activeHold } from "../limits.js";
import type { Db } from "../store.js";

export type ProjectAgent = "planner" | "worker" | "judge" | "lead" | "doctor";

export function harnessPolicy(db: Db, role: ProjectAgent, context: SettingsContext) {
  const order = resolveSetting(db, "harness.order", context);
  const legacy = resolveSetting(db, `role.${role}.harness`, context);
  const ids: readonly string[] = order.source === "default" ? [legacy.value] : order.value;
  return { ids, modelHarness: legacy.source === "default" ? ids[0]! : legacy.value, context };
}

export type HarnessPolicy = ReturnType<typeof harnessPolicy>;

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
