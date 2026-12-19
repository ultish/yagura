import { harnessPolicy, preferredHarness } from "./harness/policy.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runAgentSession, write, type RunContext, type SessionRecorder } from "./agent.js";
import { loadBootstrap, resolveSetting, type Bootstrap } from "./config.js";
import type { IsoTime, ProjectId, UnitId } from "./domain.js";
import { listDisagreements } from "./disagreements.js";
import { listDeveloperNotes } from "./notes.js";
import { layout } from "./paths.js";
import { effectiveGuidance, getPromptText, promptPlugin, setPromptText, standingFor, HISTORY_ROLES, type HistoryRole, type PromptKind } from "./prompts.js";
import { listRecords } from "./records.js";
import { getRetroWatch } from "./retro.js";
import { getProject, getUnit, listAttempts, listUnits, now, openStore, recordEvent, type Db } from "./store.js";

// Why work was sent back. Only the first four can be answered by changing a prompt; the rest are reported as what they are.
export const PROMPT_CAUSES = ["worker-lacked-information", "judge", "unclear-goal", "unit-lead"] as const;
export const REVIEW_CAUSES = [...PROMPT_CAUSES, "environment", "correct-catch"] as const;
export type ReviewCause = (typeof REVIEW_CAUSES)[number];
export const REVIEW_STATES = ["queued", "running", "done", "failed", "stopped"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];
export type SuggestionState = "open" | "accepted" | "rejected";

const MAX_NOTE = 800;
const MAX_UNITS = 30;
const NOTHING = "No unit in this project was sent back or needed fixing, so there is nothing to review.";

export interface PromptSuggestion {
  id: number;
  role: HistoryRole;
  // "notes" adds text to the project's notes for the role; "guidance" replaces the role's whole guidance for the project.
  kind: PromptKind;
  cause: ReviewCause;
  text: string;
  why: string;
  units: number[];
  state: SuggestionState;
  before: string;
  after: string;
  replacesDefault: boolean;
  // A replacement written against guidance that has changed since.
  stale: boolean;
}

export interface PromptReview {
  id: number;
  projectId: ProjectId;
  state: ReviewState;
  units: number[];
  summary: string | null;
  error: string | null;
  findings: { cause: ReviewCause; units: number[]; text: string }[];
  suggestions: PromptSuggestion[];
  startedAt: IsoTime;
  endedAt: IsoTime | null;
}

export interface ReviewEvidence {
  units: { id: UnitId; seq: number; title: string; why: string[] }[];
  omitted: number;
  // The sha of each current/<role>-guidance.md, which a suggested replacement is written against.
  guidance: Partial<Record<HistoryRole, string>>;
  files: Map<string, string>;
}

const bullets = (lines: string[]) => lines.map((l) => `- ${l.replace(/\n/g, "\n  ")}`).join("\n");

// The units that were sent back or needed fixing, each written out with what its agents were told and what came of it.
// Built field by field so token counts and cost never reach the reviewer.
export function collectEvidence(db: Db, boot: Bootstrap, projectId: ProjectId): ReviewEvidence {
  const paths = layout(boot);
  const all = listUnits(db, projectId);
  const found = all
    .filter((u) => u.type === "work")
    .flatMap((unit) => {
      const attempts = listAttempts(db, unit.id);
      const records = attempts.map((a) => ({
        a,
        judge: listRecords(db, a.id, "judge")[0]?.data,
        decision: listRecords(db, a.id, "decision")[0]?.data,
        handoff: listRecords(db, a.id, "handoff")[0]?.data,
      }));
      const notes = listDeveloperNotes(db, unit.id);
      const disagreements = listDisagreements(db, { unitId: unit.id });
      const watch = getRetroWatch(db, unit.id);
      const broke = watch && (watch.state === "reverted" || watch.state === "failed") ? watch : null;
      const why = [
        records.some((r) => r.judge && r.judge.verdict !== "approve") && "the judge did not approve a round",
        records.some((r) => r.a.role === "lead") && "a unit lead had to decide",
        records.some((r) => r.handoff?.status === "stuck" || r.a.state === "failed") && "an agent got stuck or failed",
        notes.length > 0 && "the developer sent a note",
        disagreements.length > 0 && "the developer disagreed",
        broke && `it was ${broke.state === "reverted" ? "reverted" : "failing on trunk"} after landing`,
      ].filter((w): w is string => !!w);
      return why.length ? [{ unit, records, notes, disagreements, broke, why }] : [];
    });
  const kept = found.slice(-MAX_UNITS);
  const files = new Map<string, string>();
  const versions = db.prepare("SELECT text FROM prompt_versions WHERE sha = ?");
  const copy = (name: string, path: string) => {
    if (existsSync(path)) files.set(name, readFileSync(path, "utf8"));
    return files.has(name);
  };
  const version = (sha: string | null) => {
    if (!sha) return "unknown";
    const row = versions.get(sha) as { text: string } | undefined;
    if (!row) return "unknown";
    files.set(`versions/${sha}.md`, row.text);
    return `versions/${sha}.md`;
  };

  for (const { unit, records, notes, disagreements, broke, why } of kept) {
    const planner = db
      .prepare(
        `SELECT a.n, u.seq, a.guidance_sha AS guidance, a.notes_sha AS notes FROM units w JOIN drains d ON d.id = w.created_by_drain_id
         JOIN attempts a ON a.id = d.planner_attempt_id JOIN units u ON u.id = a.unit_id WHERE w.id = ?`,
      )
      .get(unit.id) as { n: number; seq: number; guidance: string | null; notes: string | null } | undefined;
    const planned: string[] = [];
    if (planner) {
      const brief = `briefs/u${planner.seq}.${planner.n}.md`;
      if (copy(brief, paths.brief(projectId, planner.seq, planner.n))) planned.push(`brief: ${brief}`);
      planned.push(`guidance it got: ${version(planner.guidance)}`, `notes it got: ${version(planner.notes)}`);
    }
    const runs = records.map(({ a, judge, decision, handoff }) => {
      const brief = `briefs/u${unit.seq}.${a.n}.md`;
      const said = [
        copy(brief, paths.brief(projectId, unit.seq, a.n)) && `brief: ${brief}`,
        `guidance it got: ${version(a.guidanceSha)}`,
        `notes it got: ${version((db.prepare("SELECT notes_sha AS sha FROM attempts WHERE id = ?").get(a.id) as { sha: string | null }).sha)}`,
        handoff && `handoff: ${handoff.status}${handoff.reason ? `: ${handoff.reason}` : ""}`,
        ...(handoff?.did ?? []).map((d) => `did: ${d}`),
        ...(handoff?.decisions ?? []).map((d) => `decided: ${d}`),
        ...(handoff?.notes ?? []).map((d) => `noted: ${d}`),
        judge && `judge verdict: ${judge.verdict}`,
        ...(judge?.findings ?? []).map((f) => `finding: ${f}`),
        judge?.question && `judge asked: ${judge.question}`,
        decision && `unit lead chose ${decision.action}: ${decision.reason}`,
        decision?.note && `unit lead told the next agent: ${decision.note}`,
        decision?.question && `unit lead asked the developer: ${decision.question}`,
        a.failureMode && `failed: ${a.failureMode}`,
        a.stopNote && `stopped: ${a.stopNote}`,
      ].filter((l): l is string => !!l);
      return `### Run ${a.n}: ${a.role ?? "agent"}\n${bullets(said)}`;
    });
    files.set(
      `units/U${unit.seq}.md`,
      [
        `# U${unit.seq}: ${unit.title}`,
        `State: ${unit.state}. Here because ${why.join("; ")}.`,
        `## Goal\n${unit.goal}`,
        `## Acceptance\n${bullets(unit.acceptance)}`,
        unit.context.length ? `## Context the unit was given\n${bullets(unit.context)}` : "",
        planned.length ? `## The project lead's run that planned this unit\n${bullets(planned)}` : "",
        `## Runs, in order\n${runs.join("\n\n")}`,
        notes.length ? `## Developer notes\n${bullets(notes.map((n) => n.body))}` : "",
        disagreements.length ? `## Developer disagreements\n${bullets(disagreements.map((d) => `about: ${d.about}\nreason: ${d.reason}`))}` : "",
        broke ? `## After it landed\n${broke.detail ?? broke.state}` : "",
      ]
        .filter(Boolean)
        .join("\n\n") + "\n",
    );
  }
  const guidance: ReviewEvidence["guidance"] = {};
  if (kept.length)
    for (const role of HISTORY_ROLES) {
      const current = effectiveGuidance(db, boot, role, projectId);
      guidance[role] = current.sha;
      files.set(`current/${role}-guidance.md`, current.text);
      files.set(`current/${role}-notes.md`, standingFor(db, projectId, role));
    }
  return {
    units: kept.map(({ unit, why }) => ({ id: unit.id, seq: unit.seq, title: unit.title, why })),
    omitted: found.length - kept.length,
    guidance,
    files,
  };
}

const CLI = {
  finding: 'yagura review finding --cause <cause> --unit U<n> [--unit U<n>] --text "<what happened and why>"',
  suggest:
    'yagura review suggest --role planner|worker|judge|lead --cause <cause> --unit U<n> --why "<why>" (--note "<lines to add>" | --guidance-file <path>)',
  done: 'yagura review done --summary "<what you found, and why you suggest what you do or nothing>"',
};

export function renderReviewBrief(projectId: ProjectId, evidence: ReviewEvidence): string {
  return `# yagura brief: prompt review of ${projectId}

Some units of this project were sent back or needed fixing. Work out why, and suggest changes to prompts only where a prompt would have prevented it. You change nothing: the developer reads each suggestion and accepts, edits or rejects it. You have no repository here; commit nothing.

## UNITS TO REVIEW
${evidence.units.map((u) => `- U${u.seq}: ${u.title} (${u.why.join("; ")}) — units/U${u.seq}.md`).join("\n")}
${evidence.omitted ? `\n${evidence.omitted} older unit(s) are left out.\n` : ""}
## WHAT IS IN YOUR DIRECTORY
- units/: each unit's goal, acceptance, runs, verdicts, findings, lead decisions, developer notes and disagreements
- briefs/: the brief each run got
- versions/: the guidance and notes each run got
- current/: each role's guidance and notes as they are now (planner is the project lead, lead is the unit lead)

## CAUSES
- worker-lacked-information: the worker did not know something it needed
- judge: the judge lacked information or was wrong
- unclear-goal: the unit's goal or acceptance was unclear (the planner's prompt)
- unit-lead: the unit lead decided badly
- environment: verification or the environment was not set up. Not a prompt problem
- correct-catch: the rejection was right and nothing needs to change. Not a prompt problem

## HOW TO JUDGE
- Read the brief a run actually got before saying it lacked something.
- Judge by what was asked, done and rejected. What the runs spent is not a reason for anything.
- A cause that is not a prompt problem is a finding, never prompt text.
- Suggesting nothing is a good result when nothing in a prompt would have helped.
- Prefer a short addition to the project's notes (--note, at most ${MAX_NOTE} characters, plain standing orders). Replace a role's guidance (--guidance-file, the whole new text, written outside current/) only when what is there now is wrong and a note cannot fix it: a replacement cuts the project off from future updates of the default.
- Do not add what a current prompt or note already says.

## METHOD
Read every unit file, then record with:
- \`${CLI.finding}\` for each cause you found, prompt problem or not
- \`${CLI.suggest}\` for each change, with every unit that is its evidence
- \`${CLI.done}\` last, always. Without it the review counts as failed.
`;
}

type Row = Record<string, unknown>;
const reviewRow = (db: Db, id: number): Row => {
  const r = db.prepare("SELECT * FROM prompt_reviews WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw new Error(`prompt review ${id} not found`);
  return r;
};

const appended = (notes: string, text: string) => [notes.trimEnd(), text.trim()].filter(Boolean).join("\n") + "\n";

function toSuggestion(db: Db, boot: Bootstrap, projectId: ProjectId, r: Row): PromptSuggestion {
  const role = r.role as HistoryRole;
  const kind = r.kind as PromptKind;
  const text = (r.accepted_text as string | null) ?? (r.text as string);
  const state = r.state as SuggestionState;
  const current = effectiveGuidance(db, boot, role, projectId);
  const before =
    state !== "open" ? (r.before_text as string) : kind === "guidance" ? current.text : (getPromptText(db, "project", projectId, role, "notes") ?? "");
  return {
    id: r.id as number,
    role,
    kind,
    cause: r.cause as ReviewCause,
    text,
    why: r.why as string,
    units: JSON.parse(r.units_json as string) as number[],
    state,
    before,
    after: kind === "guidance" ? text.trimEnd() + "\n" : appended(before, text),
    replacesDefault: kind === "guidance",
    stale: kind === "guidance" && state === "open" && current.sha !== r.base_sha,
  };
}

export function getPromptReview(db: Db, boot: Bootstrap, id: number): PromptReview {
  const r = reviewRow(db, id);
  const projectId = r.project_id as ProjectId;
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE review_id = ? ORDER BY id`).all(id) as Row[];
  return {
    id,
    projectId,
    state: r.state as ReviewState,
    units: JSON.parse(r.units_json as string) as number[],
    summary: (r.summary as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    findings: rows("prompt_review_findings").map((f) => ({
      cause: f.cause as ReviewCause,
      units: JSON.parse(f.units_json as string) as number[],
      text: f.text as string,
    })),
    suggestions: rows("prompt_suggestions").map((s) => toSuggestion(db, boot, projectId, s)),
    startedAt: r.started_at as IsoTime,
    endedAt: (r.ended_at as IsoTime | null) ?? null,
  };
}

export function listPromptReviews(db: Db, boot: Bootstrap, projectId: ProjectId, limit = 5): PromptReview[] {
  return (db.prepare("SELECT id FROM prompt_reviews WHERE project_id = ? ORDER BY id DESC LIMIT ?").all(projectId, limit) as { id: number }[]).map((r) =>
    getPromptReview(db, boot, r.id),
  );
}

export function requestPromptReview(db: Db, projectId: ProjectId): { id: number } {
  getProject(db, projectId);
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM prompt_reviews WHERE project_id = ? AND state IN ('queued', 'running')").get(projectId))
      throw new Error(`a prompt review of ${projectId} is already under way`);
    const id = Number(db.prepare("INSERT INTO prompt_reviews (project_id, started_at) VALUES (?, ?)").run(projectId, now()).lastInsertRowid);
    recordEvent(db, "prompt_review.requested", { projectId }, { review: id });
    return { id };
  })();
}

export const queuedPromptReviews = (db: Db) =>
  db.prepare("SELECT id, project_id AS projectId FROM prompt_reviews WHERE state = 'queued' ORDER BY id").all() as { id: number; projectId: ProjectId }[];

export const runningPromptReviews = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM prompt_reviews WHERE state = 'running'").get() as { n: number }).n;

export function stopPromptReview(db: Db, id: number, reason: string): boolean {
  const r = reviewRow(db, id);
  if (r.state !== "running" && r.state !== "queued") return false;
  db.prepare("UPDATE prompt_reviews SET state = 'stopped', error = ?, ended_at = ?, token = NULL WHERE id = ?").run(reason, now(), id);
  recordEvent(db, "prompt_review.stopped", { projectId: r.project_id as ProjectId }, { review: id, reason });
  if (r.pid)
    try {
      process.kill(-(r.pid as number), "SIGTERM");
    } catch {}
  return true;
}

function end(db: Db, id: number, state: "done" | "failed", error: string | null): void {
  const changed = db
    .prepare("UPDATE prompt_reviews SET state = ?, error = ?, ended_at = ?, token = NULL WHERE id = ? AND state IN ('queued', 'running')")
    .run(state, error, now(), id).changes;
  if (changed) recordEvent(db, `prompt_review.${state}`, { projectId: reviewRow(db, id).project_id as ProjectId }, { review: id });
}

function reviewRecorder(db: Db, id: number, token: string): SessionRecorder {
  return {
    env: { YAGURA_REVIEW: String(id), YAGURA_REVIEW_TOKEN: token, YAGURA_ROLE: "reviewer" },
    switched: (harness, model) =>
      db.prepare("UPDATE prompt_reviews SET harness = ?, model = ?, session_id = NULL, pid = NULL, context_peak = 0 WHERE id = ?").run(harness, model, id),
    stopRequested: () => reviewRow(db, id).state !== "running",
    hasResult: () => reviewRow(db, id).summary !== null,
    started: (pid) => db.prepare("UPDATE prompt_reviews SET pid = ? WHERE id = ?").run(pid, id),
    session: (e) => db.prepare("UPDATE prompt_reviews SET model = ?, session_id = ? WHERE id = ?").run(e.model, e.sessionId, id),
    usage: (contextPeak) => db.prepare("UPDATE prompt_reviews SET context_peak = MAX(context_peak, ?) WHERE id = ?").run(contextPeak, id),
    cost: (usd) => db.prepare("UPDATE prompt_reviews SET cost_usd = cost_usd + ? WHERE id = ?").run(usd, id),
    finished: () => [],
  };
}

// One review: an agent in a directory holding only the evidence, reminded once if it ends without its summary.
// It runs on the project lead's harness and model, which every project has configured.
export async function runPromptReview(ctx: RunContext, id: number): Promise<void> {
  const { db, boot } = ctx;
  const projectId = reviewRow(db, id).project_id as ProjectId;
  try {
    const evidence = collectEvidence(db, boot, projectId);
    if (!evidence.units.length) {
      db.prepare("UPDATE prompt_reviews SET summary = ? WHERE id = ?").run(NOTHING, id);
      return end(db, id, "done", null);
    }
    const setting = <K extends Parameters<typeof resolveSetting>[1]>(k: K) => resolveSetting(db, k, { projectId }).value;
    const policy = harnessPolicy(db, "planner", { projectId });
    const harnessId = preferredHarness(db, policy);
    const adapter = ctx.adapters[harnessId];
    if (!adapter) throw new Error(`no adapter for harness ${harnessId}`);
    const token = randomBytes(24).toString("hex");
    const dir = join(layout(boot).project(projectId), "reviews", String(id));
    const cwd = join(dir, "evidence");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    for (const [name, text] of evidence.files) write(join(cwd, name), text);
    const brief = renderReviewBrief(projectId, evidence);
    write(join(dir, "brief.md"), brief);
    db.prepare("UPDATE prompt_reviews SET state = 'running', token = ?, units_json = ?, guidance_json = ?, harness = ? WHERE id = ?").run(
      token,
      JSON.stringify(evidence.units.map((u) => u.seq)),
      JSON.stringify(evidence.guidance),
      harnessId,
      id,
    );
    const session = (prompt: string, resume: string | undefined, log: string) =>
      runAgentSession(ctx, {
        recorder: reviewRecorder(db, id, token),
        adapter: resume ? ctx.adapters[reviewRow(db, id).harness as string]! : adapter,
        policy,
        freshPrompt: () => brief,
        run: {
          prompt,
          bin: harnessId === "claude" ? setting("harness.claude.bin") : null,
          model: setting("role.planner.model"),
          permissionMode: setting("harness.claude.permission_mode"),
          pluginDirs: [promptPlugin(db, boot, projectId)],
          addDirs: [],
          extraArgs: setting("harness.claude.extra_args"),
          disallowedTools: [],
          resume,
        },
        cwd,
        env: {},
        timeboxSeconds: setting("timebox.plan_seconds"),
        logPath: join(dir, log),
      });
    const first = await session(brief, undefined, "review.jsonl");
    const after = () => reviewRow(db, id);
    if (after().summary === null && after().state === "running" && after().session_id)
      await session(`You ended without your summary. Record what is left, then \`${CLI.done}\`.`, after().session_id as string, "review.resume.jsonl");
    if (after().summary !== null) end(db, id, "done", null);
    else
      end(
        db,
        id,
        "failed",
        `the reviewer ended without recording its summary${first.timedOut ? " (it ran out of time)" : ""}${first.stderrTail ? `: ${first.stderrTail.trim().slice(-500)}` : ""}`,
      );
  } catch (e) {
    end(db, id, "failed", e instanceof Error ? e.message : String(e));
    throw e;
  }
}

const unitList = (given: string[] | undefined, reviewed: number[]): number[] | string => {
  if (!given?.length) return "name the units that are its evidence (--unit U3)";
  const seqs = given.map((u) => Number(/^U?(\d+)$/i.exec(u.trim())?.[1]));
  const bad = given.filter((_, i) => !reviewed.includes(seqs[i]!));
  return bad.length ? `${bad.join(", ")} is not one of the units under review (${reviewed.map((s) => `U${s}`).join(", ")})` : [...new Set(seqs)];
};

// `yagura review finding|suggest|done`, inside a prompt review. None of them touches a prompt.
export async function reviewCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; output: string }> {
  const [sub, ...rest] = argv;
  if (sub !== "finding" && sub !== "suggest" && sub !== "done") return { code: 2, output: `usage: ${Object.values(CLI).join("\n       ")}\n` };
  if (!env.YAGURA_REVIEW) return { code: 2, output: "yagura review only works inside a prompt review (YAGURA_REVIEW is not set)\n" };
  let values;
  try {
    values = parseArgs({
      args: rest,
      options: {
        cause: { type: "string" },
        unit: { type: "string", multiple: true },
        text: { type: "string" },
        role: { type: "string" },
        why: { type: "string" },
        note: { type: "string" },
        "guidance-file": { type: "string" },
        summary: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (e) {
    return { code: 2, output: `${e instanceof Error ? e.message : String(e)}\nusage: ${CLI[sub]}\n` };
  }
  const boot = loadBootstrap(env);
  const db = openStore(layout(boot).db);
  const no = (why: string) => ({ code: 1, output: `yagura review ${sub}: ${why}\n` });
  try {
    const id = Number(env.YAGURA_REVIEW);
    const row = db.prepare("SELECT * FROM prompt_reviews WHERE id = ?").get(id) as Row | undefined;
    const given = Buffer.from(env.YAGURA_REVIEW_TOKEN ?? "");
    const expected = Buffer.from((row?.token as string | null) ?? "");
    if (!row || !expected.length || given.length !== expected.length || !timingSafeEqual(given, expected))
      return { code: 2, output: "yagura review refused: YAGURA_REVIEW_TOKEN does not match a running prompt review\n" };
    const reviewed = JSON.parse(row.units_json as string) as number[];
    if (sub === "done") {
      if (!values.summary?.trim()) return no("say what you found (--summary)");
      db.prepare("UPDATE prompt_reviews SET summary = ? WHERE id = ?").run(values.summary.trim(), id);
      return { code: 0, output: "summary recorded\n" };
    }
    const cause = values.cause as ReviewCause;
    if (!REVIEW_CAUSES.includes(cause)) return no(`--cause must be one of ${REVIEW_CAUSES.join(", ")}`);
    const units = unitList(values.unit, reviewed);
    if (typeof units === "string") return no(units);
    if (sub === "finding") {
      if (!values.text?.trim()) return no("say what happened and why (--text)");
      db.prepare("INSERT INTO prompt_review_findings (review_id, cause, units_json, text) VALUES (?, ?, ?, ?)").run(
        id,
        cause,
        JSON.stringify(units),
        values.text.trim(),
      );
      return { code: 0, output: "finding recorded\n" };
    }
    if (!(PROMPT_CAUSES as readonly string[]).includes(cause))
      return no(`${cause} is not a prompt problem: report it with yagura review finding and suggest nothing for it`);
    const role = values.role as HistoryRole;
    if (!HISTORY_ROLES.includes(role)) return no(`--role must be one of ${HISTORY_ROLES.join(", ")}`);
    if (!values.why?.trim()) return no("say why (--why)");
    const file = values["guidance-file"];
    if (!values.note === !file) return no("give exactly one of --note or --guidance-file");
    if (file && !existsSync(file)) return no(`no file at ${file}`);
    const kind: PromptKind = file ? "guidance" : "notes";
    const text = (file ? readFileSync(file, "utf8") : values.note!).trim();
    if (!text) return no("the suggested text is empty");
    if (kind === "notes" && text.length > MAX_NOTE) return no(`a note addition is short: ${text.length} characters is over ${MAX_NOTE}`);
    const projectId = row.project_id as ProjectId;
    const base = effectiveGuidance(db, boot, role, projectId);
    if (kind === "guidance" && base.text.trim() === text) return no("that is the guidance as it is now");
    const decidedAlready = db
      .prepare("SELECT state FROM prompt_suggestions WHERE review_id = ? AND role = ? AND kind = ? AND text = ? AND state != 'open'")
      .get(id, role, kind, text) as { state: SuggestionState } | undefined;
    if (decidedAlready) return { code: 0, output: `the developer already ${decidedAlready.state} that suggestion; nothing recorded\n` };
    // Running a command again replaces what is still open: one replacement per role, one note per wording.
    db.prepare("DELETE FROM prompt_suggestions WHERE review_id = ? AND role = ? AND kind = ? AND state = 'open' AND (kind = 'guidance' OR text = ?)").run(
      id,
      role,
      kind,
      text,
    );
    db.prepare("INSERT INTO prompt_suggestions (review_id, role, kind, cause, text, why, units_json, base_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      id,
      role,
      kind,
      cause,
      text,
      values.why.trim(),
      JSON.stringify(units),
      (JSON.parse(row.guidance_json as string) as ReviewEvidence["guidance"])[role]!,
    );
    return { code: 0, output: "suggestion recorded; the developer decides\n" };
  } finally {
    db.close();
  }
}

function openSuggestion(db: Db, id: number) {
  const s = db.prepare("SELECT s.*, r.project_id FROM prompt_suggestions s JOIN prompt_reviews r ON r.id = s.review_id WHERE s.id = ?").get(id) as
    Row | undefined;
  if (!s) throw new Error(`suggestion ${id} not found`);
  if (s.state !== "open") throw new Error(`that suggestion was already ${s.state as string}`);
  return s;
}

const decided = (db: Db, s: Row, state: "accepted" | "rejected", before: string, accepted: string | null) => {
  db.prepare("UPDATE prompt_suggestions SET state = ?, before_text = ?, accepted_text = ?, decided_at = ? WHERE id = ?").run(
    state,
    before,
    accepted,
    now(),
    s.id,
  );
  recordEvent(db, `prompt_suggestion.${state}`, { projectId: s.project_id as ProjectId }, { suggestion: s.id, role: s.role, kind: s.kind });
};

// The only way a suggestion reaches a prompt. `edited` is the developer's own wording in place of the reviewer's;
// `seen` is the guidance their diff was against, so a replacement never overwrites text they were not shown.
export function acceptSuggestion(db: Db, boot: Bootstrap, id: number, edited?: string, seen?: string): void {
  db.transaction(() => {
    const s = openSuggestion(db, id);
    const projectId = s.project_id as ProjectId;
    const role = s.role as HistoryRole;
    const kind = s.kind as PromptKind;
    const text = (edited ?? (s.text as string)).trim();
    if (!text) throw new Error("the text is empty; reject the suggestion instead");
    const view = toSuggestion(db, boot, projectId, s);
    if (kind === "guidance" && seen !== undefined && seen !== view.before)
      throw new Error(`the ${role} guidance changed since this diff was shown; check it again`);
    if (view.stale && edited === undefined)
      throw new Error(`the ${role} guidance changed since this was suggested; edit the suggestion against what it says now, or reject it`);
    setPromptText(db, boot, "project", projectId, role, kind, kind === "guidance" ? text : appended(view.before, text));
    decided(db, s, "accepted", view.before, text);
  })();
}

export function rejectSuggestion(db: Db, boot: Bootstrap, id: number): void {
  db.transaction(() => {
    const s = openSuggestion(db, id);
    decided(db, s, "rejected", toSuggestion(db, boot, s.project_id as ProjectId, s).before, null);
  })();
}
