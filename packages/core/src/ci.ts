import type { AttemptId, Sha, Unit } from "./domain.js";
import { ciState, forgeFor, getMergeRequest, type CiCheck, type CiState } from "./forge.js";
import { getRecord } from "./records.js";
import { getAttempt, getRepo, getUnit, listAttempts, recordEvent, type Db } from "./store.js";

// CI on one commit, as the forge reports it on the unit's pull request. no-forge: the repo has no pull request to read CI from.
// unreadable: the forge did not answer, which says nothing about CI.
export type CiReport = { state: CiState | "no-forge"; checks: CiCheck[] } | { state: "unreadable"; error: string };

export async function readCi(db: Db, unit: Unit, head: Sha): Promise<CiReport> {
  try {
    const forge = forgeFor(db, getRepo(db, unit.repoId!));
    const mr = getMergeRequest(db, unit.id);
    if (!forge || !mr) return { state: "no-forge", checks: [] };
    const status = await forge.status(mr.number);
    const checks = status.headSha === head ? status.checks : [];
    return { state: ciState(checks), checks };
  } catch (e) {
    return { state: "unreadable", error: (e instanceof Error ? e.message : String(e)).split("\n")[0]! };
  }
}

export const describeChecks = (checks: CiCheck[]) => checks.map((c) => `${c.name}: ${c.state}${c.url ? ` (${c.url})` : ""}`);

export function ciSection(ci: CiReport, head: Sha): string {
  const at = head.slice(0, 10);
  switch (ci.state) {
    case "no-forge":
      return "This repo has no pull request yagura reads CI from. There is no CI result to wait for or to look up.";
    case "none":
      return `The forge had no CI result for ${at} when your session started. Many repos have no CI, and that is not a finding. If the repo has it, a run that was only just triggered can take a moment to appear.`;
    case "unreadable":
      return `yagura could not read CI for ${at} (${ci.error}). That says nothing about whether it passed.`;
    default:
      return [`What the forge reported for ${at} when your session started:`, ...describeChecks(ci.checks).map((c) => `- ${c}`)].join("\n");
  }
}

export function recordCi(db: Db, unit: Unit, attemptId: AttemptId, head: Sha, ci: CiReport): void {
  recordEvent(db, "judge.ci", { projectId: unit.projectId, unitId: unit.id, attemptId }, { head, ...ci });
}

// An approval that waits for CI needs a CI run to wait for. A sandboxed session cannot reach the forge, so what yagura read when it
// started the judge stands in.
export async function afterCiProblem(db: Db, attemptId: AttemptId): Promise<string | null> {
  const attempt = getAttempt(db, attemptId);
  const now = await readCi(db, getUnit(db, attempt.unitId), attempt.headSha!);
  switch (now.state) {
    case "running":
    case "passed":
      return null;
    case "failed":
      return `CI already failed on this head (${describeChecks(now.checks.filter((c) => c.state === "failed")).join("; ")}): record \`changes\` if this change caused it`;
    case "no-forge":
    case "none":
    case "incomplete":
      return "--after-ci needs a CI run in progress on this head, and there is none: leave it out, and judge an outcome that needs CI on what you can show";
    case "unreadable": {
      const row = db.prepare("SELECT data_json FROM events WHERE attempt_id = ? AND type = 'judge.ci' ORDER BY id DESC LIMIT 1").get(attemptId) as
        { data_json: string } | undefined;
      const started = row ? (JSON.parse(row.data_json) as CiReport).state : null;
      return started === "running" || started === "passed" ? null : `yagura could not read CI for this head (${now.error})`;
    }
  }
}

// The judge's approval the unit stands on, while it still waits for CI to show what the judge could not.
export function awaitsCi(db: Db, unit: Unit): boolean {
  const judge = listAttempts(db, unit.id)
    .filter((a) => a.role === "judge")
    .at(-1);
  const record = judge && getRecord(db, judge.id, "judge");
  if (record?.verdict !== "approve" || !record.afterCi) return false;
  return !db.prepare("SELECT 1 FROM events WHERE unit_id = ? AND type = 'ci.confirmed' AND json_extract(data_json, '$.judge') = ?").get(unit.id, judge!.id);
}

export function confirmCi(db: Db, unit: Unit, head: Sha): void {
  const judge = listAttempts(db, unit.id)
    .filter((a) => a.role === "judge")
    .at(-1)!;
  recordEvent(db, "ci.confirmed", { projectId: unit.projectId, unitId: unit.id }, { judge: judge.id, head });
}
