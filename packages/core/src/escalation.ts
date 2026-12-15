import type { UnitId } from "./domain.js";
import { getRecord } from "./records.js";
import { listAttempts, type Db } from "./store.js";

// Judge verdicts of "changes" on a unit, those from judge attempts before attempt `beforeN` when given. Worker crashes, timeouts and developer notes never reach a judge, so they never count.
export function judgeRejections(db: Db, unitId: UnitId, beforeN = Infinity): number {
  return listAttempts(db, unitId).filter((a) => a.role === "judge" && a.n < beforeN && getRecord(db, a.id, "judge")?.verdict === "changes").length;
}

export interface ModelSettings {
  model: string | null;
  expert: string | null;
  after: number;
}

export const escalatedAt = (rejections: number, s: ModelSettings): boolean => s.expert !== null && rejections >= s.after;

export const workerModel = (rejections: number, s: ModelSettings): string | null => (escalatedAt(rejections, s) ? s.expert : s.model);
