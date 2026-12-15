import { z } from "zod";
import type { ProjectId, Unit } from "./domain.js";
import { applyDelta, PlanDelta, PlanUnit } from "./plan.js";
import { getProject, setProjectState, type Db } from "./store.js";

export class SubmitInvalid extends Error {}

export const Submission = z.array(z.object({ project: z.string().min(1), units: z.array(PlanUnit).min(1) }).strict()).min(1);
export type Submission = z.input<typeof Submission>;

// Units go in the order listed, so "earlier in this submission" means earlier in the list.
function checkKeyRefs(groups: z.output<typeof Submission>): void {
  const all = new Set(groups.flatMap((g) => g.units.map((u) => `${g.project}/${u.key}`)));
  const made = new Set<string>();
  for (const g of groups) {
    for (const u of g.units) {
      for (const ref of u.after) {
        const full = ref.includes("/") ? ref : `${g.project}/${ref}`;
        if (/^(?:[^/]+\/)?U\d+$/.test(ref) || made.has(full)) continue;
        const why = all.has(full)
          ? "a unit that comes later in this submission; put the unit that is waited for first"
          : "neither an existing unit nor a unit created earlier in this submission";
        throw new SubmitInvalid(`${g.project}: unit ${u.key} comes after "${ref}", which is ${why}`);
      }
      made.add(`${g.project}/${u.key}`);
    }
  }
}

export function submitUnits(db: Db, input: unknown): Record<string, string[]> {
  const parsed = Submission.safeParse(input);
  if (!parsed.success) throw new SubmitInvalid(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const groups = parsed.data;
  for (const g of groups) {
    try {
      getProject(db, g.project as ProjectId);
    } catch {
      throw new SubmitInvalid(`project ${g.project} does not exist`);
    }
  }
  checkKeyRefs(groups);
  return db.transaction(() => {
    const made = new Map<string, Unit>();
    const out: Record<string, string[]> = {};
    for (const g of groups) {
      const id = g.project as ProjectId;
      if (getProject(db, id).state === "closed") setProjectState(db, id, "active");
      const { added } = applyDelta(db, id, PlanDelta.parse({ add: g.units }), null, made);
      added.forEach((u, i) => made.set(`${g.project}/${g.units[i]!.key}`, u));
      out[g.project] = [...(out[g.project] ?? []), ...added.map((u) => `U${u.seq}`)];
    }
    return out;
  })();
}
