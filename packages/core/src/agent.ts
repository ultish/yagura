import { agentTrace, type AgentTrace } from "./agent-trace.js";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { stopProcessGroup } from "./cleanup.js";
import { resolveSetting, type Bootstrap } from "./config.js";
import type { Attempt, HarnessEvent, ProjectId, Role, Unit } from "./domain.js";
import type { HarnessAdapter, HarnessRun } from "./harness/adapter.js";
import { harnessHasRoom, modelForHarness, type HarnessPolicy } from "./harness/policy.js";
import { activeHold, clearHold, contextLimit, holdHarness, limitUntil } from "./limits.js";
import { missingSkills, REQUIRED_SKILLS } from "./skills.js";
import { steerChannel, type SteerChannel } from "./steer.js";
import { logCmdPath, logStderrPath, logStdinPath, logTimesPath } from "./paths.js";
import { missingRecords } from "./records.js";
import { getAttempt, getProject, getUnit, recordEvent, setProjectState, updateAttempt, type Db } from "./store.js";
import type { AttemptId } from "./domain.js";

export interface RunContext {
  db: Db;
  boot: Bootstrap;
  adapters: Record<string, HarnessAdapter>;
  cli: string[];
  onEvent?: (e: HarnessEvent) => void;
}

export type FinalEvent = Extract<HarnessEvent, { kind: "final" }>;

export interface SessionResult {
  final: FinalEvent | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stderrTail: string;
  lastActivity: string | null;
  skills: string[];
  missingSkills: string[];
}

const KILL_GRACE_MS = 10_000;

const shellQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

export function installCliShim(ctx: RunContext): string {
  const bin = join(ctx.boot.home, "bin");
  write(join(bin, "yagura"), `#!/bin/sh\nexec ${ctx.cli.map(shellQuote).join(" ")} "$@"\n`);
  chmodSync(join(bin, "yagura"), 0o755);
  return bin;
}

export function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function describeCall(e: Extract<HarnessEvent, { kind: "tool_call" }>): string {
  const input = e.input as Record<string, unknown> | null;
  const detail = input?.skill ?? input?.command ?? input?.file_path ?? input?.pattern ?? input?.description ?? "";
  return `${e.name}: ${String(detail).slice(0, 120)}`;
}

export interface SessionRecorder {
  env: Record<string, string>;
  started(pid: number | null): void;
  session(e: Extract<HarnessEvent, { kind: "session" }>): void;
  usage(contextPeak: number, tokensOut: number): void;
  cost(usd: number): void;
  finished(skills: string[]): string[];
  steers?: SteerChannel;
  // Present when the session may wait out a usage limit: told the reset time while it waits, then null when it resumes.
  limited?(until: string | null): void;
  stopRequested?(): boolean;
  switched?(harness: string, model: string | null): void;
  sandboxProfile?(harness: string, profile: "restricted" | "loopback" | "full-access"): void;
  hasResult?(): boolean;
}

const STEER_POLL_MS = 1000;

// A resumed session already loaded the skills its first round did, so those count toward METHOD.
// Only the session yagura started for an attempt knows its token, so no other process can record evidence in that attempt's name.
function issueEvidenceToken(db: Db, attemptId: AttemptId): string {
  const token = randomBytes(24).toString("hex");
  db.prepare("UPDATE attempts SET evidence_token = ? WHERE id = ?").run(token, attemptId);
  return token;
}

export function attemptRecorder(
  db: Db,
  s: { attempt: Attempt; unit: Unit; projectId: ProjectId; role: Role; inheritedSkills?: string[]; projectSkills?: string[] },
): SessionRecorder {
  const refs = { projectId: s.projectId, unitId: s.unit.id, attemptId: s.attempt.id };
  return {
    env: {
      YAGURA_ATTEMPT: String(s.attempt.id),
      YAGURA_EVIDENCE_TOKEN: issueEvidenceToken(db, s.attempt.id),
      YAGURA_PROJECT: s.projectId,
      YAGURA_UNIT: `U${s.unit.seq}`,
      YAGURA_ROLE: s.role,
    },
    switched: (harness, model) => {
      const previous = getAttempt(db, s.attempt.id).harness;
      if (previous !== harness) recordEvent(db, "attempt.harness_switched", refs, { from: previous, to: harness, model });
      updateAttempt(db, s.attempt.id, {
        harness,
        model,
        pid: null,
        sessionId: null,
        resumesAttemptId: null,
        pluginVersions: {},
        contextPeak: 0,
        limitedUntil: null,
      });
    },
    sandboxProfile: (harness, profile) => {
      recordEvent(db, "attempt.codex_sandbox_profile", refs, { harness, profile });
    },
    hasResult: () => missingRecords(db, s.attempt.id, s.role).length === 0,
    started: (pid) => {
      updateAttempt(db, s.attempt.id, { pid, role: s.role });
      recordEvent(db, "attempt.started", refs, { pid, role: s.role });
    },
    session: (e) => updateAttempt(db, s.attempt.id, { pluginVersions: e.plugins, model: e.model, sessionId: e.sessionId }),
    usage: (contextPeak, tokensOut) => updateAttempt(db, s.attempt.id, { contextPeak, tokensOut }),
    cost: (usd) => db.prepare("UPDATE attempts SET cost_usd = cost_usd + ? WHERE id = ?").run(usd, s.attempt.id),
    steers: steerChannel(db, s.attempt.id),
    limited: (until) => {
      if (getAttempt(db, s.attempt.id).limitedUntil === until) return;
      updateAttempt(db, s.attempt.id, { limitedUntil: until });
      if (until) recordEvent(db, "attempt.limited", refs, { until });
    },
    stopRequested: () => getAttempt(db, s.attempt.id).stopNote !== null,
    finished: (skills) => {
      const inherited = getAttempt(db, s.attempt.id).harness === s.attempt.harness ? (s.inheritedSkills ?? []) : [];
      const loaded = [...new Set([...inherited, ...skills])];
      const missing = getAttempt(db, s.attempt.id).stopNote !== null ? [] : missingSkills(s.role, loaded, s.projectSkills);
      updateAttempt(db, s.attempt.id, { skills: loaded, missingSkills: missing });
      if (missing.length) recordEvent(db, "attempt.method_miss", refs, { role: s.role, missing, loaded: skills });
      return missing;
    },
  };
}

type SessionSpec = {
  recorder: SessionRecorder;
  adapter: HarnessAdapter;
  policy?: HarnessPolicy;
  modelKind?: "model" | "expert_model";
  legacyModel?: string | null;
  freshPrompt?: () => string;
  projectSkills?: readonly string[];
  run: HarnessRun;
  cwd: string;
  env: Record<string, string>;
  timeboxSeconds: number;
  logPath: string;
  // Stop what the session left running in its process group, for a checkout that is deleted when it ends.
  reapLeftovers?: boolean;
};

const LIMIT_POLL_MS = 1000;
export const LIMIT_RESUME_PROMPT = "The account's usage limit has reset. Carry on from where you stopped.";

// A session the account's usage limit refused holds every session on its harness until the window resets, then resumes where it
// stopped; its attempt keeps going rather than failing a try. A recorder without `limited` (the watchman's chat turn) does not wait.
export async function runAgentSession(ctx: RunContext, s: SessionSpec): Promise<SessionResult> {
  write(s.logPath, "");
  write(logTimesPath(s.logPath), "");
  write(logStderrPath(s.logPath), "");
  write(logCmdPath(s.logPath), "");
  const usage = { contextPeak: 0, tokensOut: 0 };
  const skills: string[] = [];
  const exhausted = new Set<string>();
  let adapter = s.adapter;
  const candidates = s.policy?.ids ?? [adapter.id];
  for (const id of candidates) {
    if (!ctx.adapters[id] && id !== adapter.id) throw new Error(`no adapter for harness ${id}`);
  }
  let sourceRun = s.run;
  const configuredRun = (next: HarnessAdapter): HarnessRun => {
    const context = s.policy?.context ?? {};
    const modelHarness = s.policy?.modelHarness ?? s.adapter.id;
    const role = s.recorder.env.YAGURA_ROLE ?? sourceRun.role ?? "";
    return {
      ...sourceRun,
      cwd: s.cwd,
      role,
      sandboxProfile: next.id === "codex" ? resolveSetting(ctx.db, "harness.codex.sandbox_profile", context).value : undefined,
      model: modelForHarness(ctx.db, role, next.id, context, s.legacyModel !== undefined ? s.legacyModel : s.run.model, modelHarness, s.modelKind),
      bin:
        next.id === "claude"
          ? resolveSetting(ctx.db, "harness.claude.bin", context).value
          : next.id === "codex"
            ? resolveSetting(ctx.db, "harness.codex.bin", context).value
            : null,
      extraArgs:
        next.id === "claude"
          ? resolveSetting(ctx.db, "harness.claude.extra_args", context).value
          : next.id === "codex"
            ? resolveSetting(ctx.db, "harness.codex.extra_args", context).value
            : [],
      home: ctx.boot.home,
      requiredSkills: [...(REQUIRED_SKILLS[s.recorder.env.YAGURA_ROLE as keyof typeof REQUIRED_SKILLS] ?? []), ...(s.projectSkills ?? [])],
    };
  };
  let run = configuredRun(adapter);
  const finish = (once: Awaited<ReturnType<typeof runOnce>>) => {
    const missingSkills = s.recorder.finished(skills);
    return { ...once.result, skills, missingSkills };
  };

  for (;;) {
    const heldAtStart = activeHold(ctx.db, adapter.id);
    const once = await runOnce(ctx, { ...s, adapter }, run, usage, skills);
    const final = once.result.final;
    const succeeded = !once.refused && !once.result.timedOut && once.result.exitCode === 0 && final?.isError === false;
    // A hold set or extended while this session ran is newer news than its success.
    if (heldAtStart && succeeded && activeHold(ctx.db, adapter.id)?.until === heldAtStart.until) clearHold(ctx.db, adapter.id);
    const outOfContext =
      !once.refused &&
      !once.result.timedOut &&
      (final?.stopReason === "context_limit" ||
        (final?.isError !== false &&
          contextLimit.test(`${final?.text ?? ""}
${once.result.stderrTail}`)));
    if (once.refused) {
      once.trace.say(`usage limit refused this session (resets ${once.refused.resetsAt ?? "at an unknown time"})`);
      holdHarness(ctx.db, adapter.id, limitUntil(once.refused.resetsAt), final?.text || "the account's usage limit");
    }
    if (outOfContext) exhausted.add(adapter.id);
    if ((!once.refused && !outOfContext) || s.recorder.stopRequested?.()) return finish(once);
    if (s.policy && s.recorder.hasResult?.()) return finish(once);

    let waitingUntil: string | null = null;
    for (;;) {
      const alternatives = candidates.filter((id) => id !== adapter.id && !exhausted.has(id));
      const backup = alternatives.find((id) => !activeHold(ctx.db, id) && harnessHasRoom(ctx.db, id));
      const next = backup ? ctx.adapters[backup] : undefined;
      if (next) {
        recordEvent(
          ctx.db,
          "harness.fallback",
          { projectId: s.policy?.context.projectId ?? undefined },
          {
            role: s.recorder.env.YAGURA_ROLE,
            from: adapter.id,
            to: next.id,
            reason: outOfContext ? "context limit" : "usage limit",
          },
        );
        adapter = next;
        sourceRun = {
          ...s.run,
          resume: undefined,
          prompt: `${s.freshPrompt?.() ?? s.run.prompt}

The previous harness reached a limit. Its session is unavailable here. Review the current work and Yagura records before continuing.`,
        };
        run = configuredRun(adapter);
        skills.length = 0;
        usage.contextPeak = 0;
        s.recorder.limited?.(null);
        s.recorder.switched?.(adapter.id, run.model);
        break;
      }

      const hold = activeHold(ctx.db, adapter.id);
      if (!outOfContext && !hold) {
        s.recorder.limited?.(null);
        run = once.sessionId && adapter.canResume ? { ...run, resume: once.sessionId, prompt: LIMIT_RESUME_PROMPT } : configuredRun(adapter);
        break;
      }
      if (outOfContext || (!s.recorder.limited && !alternatives.length)) return finish(once);
      if (hold && waitingUntil !== hold.until) {
        s.recorder.limited?.(hold.until);
        waitingUntil = hold.until;
        once.trace.say(`waiting on the account's usage limit until ${hold.until}; log ${s.logPath}`);
      }
      await new Promise((r) => setTimeout(r, hold ? Math.max(10, Math.min(LIMIT_POLL_MS, Date.parse(hold.until) - Date.now())) : LIMIT_POLL_MS));
      if (s.recorder.stopRequested?.()) {
        s.recorder.limited?.(null);
        return finish(once);
      }
    }
  }
}

// A default for every session; a value the daemon's own environment already has wins.
const SESSION_ENV_DEFAULTS = { PSTACK_DISABLE_WORKTREES: "1" };

async function runOnce(
  ctx: RunContext,
  s: SessionSpec,
  run: HarnessRun,
  usage: { contextPeak: number; tokensOut: number },
  skills: string[],
): Promise<{
  result: Omit<SessionResult, "skills" | "missingSkills">;
  sessionId: string | null;
  refused: { resetsAt: string | null } | null;
  trace: AgentTrace;
}> {
  const bin = ctx.cli.length ? installCliShim(ctx) : null;
  const added: Record<string, string> = {
    YAGURA_HOME: ctx.boot.home,
    ...s.recorder.env,
    ...(bin ? { YAGURA_CLI: join(bin, "yagura"), PATH: `${bin}:${process.env.PATH ?? ""}` } : {}),
  };
  if (s.adapter.id === "codex") s.recorder.sandboxProfile?.(s.adapter.id, run.sandboxProfile ?? "restricted");
  const {
    argv,
    stdin,
    skills: suppliedSkills,
  } = s.adapter.command({
    ...run,
    role: s.recorder.env.YAGURA_ROLE,
    shellEnv: Object.keys({ ...SESSION_ENV_DEFAULTS, ...s.adapter.env, ...s.env, ...added }),
  });
  const parse = s.adapter.createParser?.() ?? s.adapter.parse;
  const normalizedLog = !!s.adapter.createParser || (s.policy?.ids.length ?? 0) > 1;
  const [cmd, ...args] = argv as [string, ...string[]];
  recordCommand(s, argv, stdin, added);
  const env = { ...SESSION_ENV_DEFAULTS, ...process.env, ...s.adapter.env, ...s.env, ...added };
  const { YAGURA_ROLE: role = "agent", YAGURA_THREAD: thread, YAGURA_ATTEMPT: attempt } = s.recorder.env;
  const who = thread ? `${role} thread ${thread}` : `${role} attempt ${attempt ?? "?"}`;
  const trace = agentTrace({
    who,
    logPath: s.logPath,
    prompt: run.prompt,
    stdin,
    session: { ...s.adapter.env, ...s.env },
    inherited: { ...process.env, ...added },
  });
  trace.starting(cmd, run.resume);
  const child = spawn(cmd, args, { cwd: s.cwd, detached: true, stdio: ["pipe", "pipe", "pipe"], env });
  s.recorder.started(child.pid ?? null);
  trace.spawned(child.pid);
  child.stdout.on("data", () => trace.stdout());
  child.on("exit", (code, signal) => trace.exited(code, signal));
  child.on("close", () => trace.close());
  child.stdin.on("error", () => {});
  let launchError: string | null = null;
  child.on("error", (e) => {
    launchError = `could not run ${cmd}: ${e.message}`;
    trace.say(`${launchError}; command ${logCmdPath(s.logPath)}`);
  });
  // A harness that reads messages from stdin stays alive after its result until stdin closes. Input closes on the result even with a message unread:
  // answering it would start a new response whose text replaces the handoff.
  const inFlight: { id: number; body: string }[] = [];
  let poll: NodeJS.Timeout | null = null;
  const closeInput = () => {
    if (poll) clearInterval(poll);
    poll = null;
    child.stdin.end();
  };
  if (s.adapter.message && s.recorder.steers) {
    const { message } = s.adapter;
    const steers = s.recorder.steers;
    child.stdin.write(stdin);
    poll = setInterval(() => {
      for (const m of steers.pending()) {
        child.stdin.write(message(m.body));
        steers.sent(m.id);
        inFlight.push(m);
      }
    }, STEER_POLL_MS);
  } else if (s.adapter.message) {
    child.stdin.write(stdin);
  } else child.stdin.end(stdin);

  let final: FinalEvent | null = null;
  let lastActivity: string | null = null;
  let sessionId: string | null = null;
  let refused: { resetsAt: string | null } | null = null;
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    appendFileSync(logStderrPath(s.logPath), d);
    stderr = (stderr + d.toString()).slice(-4000);
    trace.stderr(d.toString());
  });

  let timedOut = false;
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, signal);
      } catch {}
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    trace.say(`timed out after ${s.timeboxSeconds} s (its timebox); sending SIGTERM to pid ${child.pid}; log ${s.logPath}`);
    killGroup("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) trace.say(`pid ${child.pid} is still running; sending SIGKILL`);
      killGroup("SIGKILL");
    }, KILL_GRACE_MS).unref();
  }, s.timeboxSeconds * 1000);

  let reaped = Promise.resolve();
  child.on("exit", () => {
    if (s.reapLeftovers && child.pid) reaped = stopProcessGroup(child.pid);
  });

  let lineNo = -1;
  for await (const line of createInterface({ input: child.stdout })) {
    let events: HarnessEvent[] = [];
    try {
      events = parse(line).map((event) =>
        event.kind === "session" ? { ...event, harness: s.adapter.id, ...(event.model === null && run.model ? { model: run.model } : {}) } : event,
      );
    } catch {}
    if (events.some((e) => e.kind === "partial")) continue;
    lineNo++;
    const stored = normalizedLog ? JSON.stringify({ yagura_raw: line, yagura_events: events }) : line;
    appendFileSync(s.logPath, `${stored}\n`);
    appendFileSync(logTimesPath(s.logPath), `${Date.now()}\n`);
    for (const e of events) {
      trace.event(e.kind === "ignored" ? e.type : e.kind);
      if (e.kind === "final" && e.isError) trace.say(`agent returned an error result: ${trace.clean(e.text.split("\n")[0]!)}`);
      if (e.kind === "session") {
        if (sessionId === null && suppliedSkills) skills.push(...suppliedSkills);
        sessionId = e.sessionId;
        s.recorder.session(e);
      }
      if (e.kind === "usage") {
        usage.contextPeak = Math.max(usage.contextPeak, e.contextTokens);
        usage.tokensOut += e.outputTokens;
        s.recorder.usage(usage.contextPeak, usage.tokensOut);
      }
      if (e.kind === "limit" && e.status === "rejected") refused = { resetsAt: e.resetsAt };
      if (e.kind === "tool_call") {
        lastActivity = describeCall(e);
        const skill = (e.input as { skill?: unknown } | null)?.skill;
        if (e.name === "Skill" && typeof skill === "string") skills.push(skill);
      }
      if (e.kind === "user_text") {
        const i = inFlight.findIndex((m) => m.body === e.text.trim());
        if (i >= 0) s.recorder.steers?.delivered(inFlight.splice(i, 1)[0]!.id, lineNo);
      }
      if (e.kind === "final") {
        final = e;
        if (e.costUsd) s.recorder.cost(e.costUsd);
        if (s.adapter.message) closeInput();
      }
      ctx.onEvent?.(e);
    }
  }
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    }
  });
  await reaped;
  if (launchError) stderr = `${launchError}\n${stderr}`.slice(0, 4000);
  clearTimeout(timer);
  if (poll) clearInterval(poll);
  for (const m of inFlight) s.recorder.steers?.undelivered(m.id, "the agent finished before reading it");
  for (const m of s.recorder.steers?.pending() ?? []) s.recorder.steers?.undelivered(m.id, "the agent had already finished");

  return {
    result: { final, exitCode: exit.code, signal: exit.signal, timedOut, stderrTail: withoutShellNoise(stderr), lastActivity },
    sessionId,
    refused,
    trace,
  };
}

// An interactive shell with no terminal (the bash -ic wrapper setup.sh writes) prints these on every start; they hide the real error in a tail.
const SHELL_NOISE = /^.*(cannot set terminal process group|no job control in this shell).*\n?/gm;
export const withoutShellNoise = (stderr: string) => stderr.replace(SHELL_NOISE, "");

// The command written as a script that starts the same session again by hand. Environment values (s.env) can be secrets, and a token
// would let the copy record into the real attempt, so only their names are kept.
function recordCommand(s: SessionSpec, argv: string[], stdin: string, added: Record<string, string>): void {
  writeFileSync(logStdinPath(s.logPath), stdin);
  const kept = Object.entries(added).filter(([k]) => !k.endsWith("_TOKEN"));
  const unset = [...Object.keys(s.env), ...Object.keys(added).filter((k) => k.endsWith("_TOKEN"))];
  const lines = [
    `# started ${new Date().toISOString()}`,
    ...(unset.length ? [`# also set, values not kept: ${unset.join(" ")}`] : []),
    `cd ${shellQuote(s.cwd)} && env ${kept.map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ")} ${argv.map(shellQuote).join(" ")} < ${shellQuote(logStdinPath(s.logPath))}`,
    "",
  ];
  appendFileSync(logCmdPath(s.logPath), lines.join("\n"));
}

export function stopAttempt(db: Db, attemptId: AttemptId, note: string | null): boolean {
  const attempt = getAttempt(db, attemptId);
  if (attempt.state !== "running" || !attempt.pid) return false;
  updateAttempt(db, attemptId, { stopNote: note ?? "" });
  const unit = getUnit(db, attempt.unitId);
  recordEvent(db, "attempt.stop_requested", { projectId: unit.projectId, unitId: unit.id, attemptId }, { note });
  try {
    process.kill(-attempt.pid, "SIGTERM");
  } catch {}
  return true;
}

// Closing by hand ends what is running for the project, then closes it; its units and history stay as they are.
export function closeProject(db: Db, projectId: ProjectId): void {
  if (getProject(db, projectId).state === "closed") throw new Error(`project ${projectId} is already closed`);
  const running = db.prepare("SELECT a.id FROM attempts a JOIN units u ON u.id = a.unit_id WHERE u.project_id = ? AND a.state = 'running'").all(projectId) as {
    id: AttemptId;
  }[];
  for (const a of running) stopAttempt(db, a.id, "the project was closed");
  recordEvent(db, "project.closed_by_hand", { projectId }, { stopped: running.length });
  setProjectState(db, projectId, "closed");
}

export function stopRequested(db: Db, attemptId: AttemptId): { stopped: boolean; note: string | null } {
  const note = getAttempt(db, attemptId).stopNote;
  return { stopped: note !== null, note: note || null };
}
