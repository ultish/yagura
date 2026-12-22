import { useProjectName } from "../lib/project-names";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  streamUrl,
  useApi,
  useNow,
  type Attempt,
  type AttemptDetail,
  type EvidenceRun,
  type LogLine,
  type ProjectDetail,
  type Steer,
  type UnitStory,
} from "../api";
import { slotLine } from "./environment-values";
import { roleOf } from "../lib/units";
import { RoleLabel } from "../ui/RoleIcon";
import { clock, duration, modelName, tokens, when } from "../lib/format";
import { Inline, Markdown } from "../lib/markdown";
import { SendTextarea } from "../ui/SendTextarea";
import { byTime, type TimeOrder } from "../lib/sort";
import { buildTimeline, type Step } from "../lib/timeline";
import { OrderToggle, useTimeOrder } from "../ui/OrderToggle";
import { Link } from "../ui/Link";
import { PageHead } from "../ui/PageHead";
import { contextShown, contextUsed } from "../lib/context";
import { RunningDot } from "../ui/Running";
import { DiffView, RunView } from "../ui/evidence";
import { NoteForm, useAction } from "../ui/rows";

// A session's log, and its new lines while it runs; `base` is the session's API path (an attempt's, or a doctor run's).
export function useLog(base: string | null, live: boolean): LogLine[] {
  const [lines, setLines] = useState<LogLine[]>([]);
  useEffect(() => {
    setLines([]);
    if (!base) return;
    let source: EventSource | null = null;
    let cancelled = false;
    api<{ lines: LogLine[]; next: number }>(`${base}/log`).then((r) => {
      if (cancelled) return;
      setLines(r.lines);
      if (!live) return;
      source = new EventSource(streamUrl(`${base}/stream?from=${r.next}`));
      source.addEventListener("line", (e) => setLines((ls) => [...ls, JSON.parse((e as MessageEvent<string>).data) as LogLine]));
      source.addEventListener("end", () => source?.close());
    });
    return () => {
      cancelled = true;
      source?.close();
    };
  }, [base, live]);
  return lines;
}

const rel = (at: number | null, start: number | null) => {
  if (!at || !start) return "";
  const s = Math.max(0, Math.round((at - start) / 1000));
  return `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const STEER_STATE: Record<Steer["state"], string> = {
  pending: "sending…",
  sent: "sent · it reads this after its current step",
  delivered: "read",
  undelivered: "not read",
};

export function SteerBox({ attemptId }: { attemptId: number }) {
  const [text, setText] = useState("");
  const steers = useApi<Steer[]>(`/api/attempts/${attemptId}/steers`, { poll: 2000 });
  const action = useAction();
  const open = (steers.data ?? []).filter((s) => s.state !== "delivered");
  const canSend = !action.busy && text.trim().length > 0;
  const send = () => {
    if (!canSend) return;
    void action.run(async () => {
      await api(`/api/attempts/${attemptId}/steer`, { body: { message: text } });
      setText("");
      steers.reload();
    });
  };
  return (
    <div className="steer-box">
      {open.map((s) => (
        <div key={s.id} className={`mono steer-pending${s.state === "undelivered" ? " s-bell" : ""}`}>
          <span>{STEER_STATE[s.state]}</span>
          {s.reason && <span> ({s.reason})</span>}: {s.body}
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
        <div style={{ flexGrow: 1, minWidth: 0 }}>
          <label htmlFor="steer" className="sr-only">
            Tell the agent something
          </label>
          <SendTextarea
            id="steer"
            value={text}
            readOnly={action.busy}
            aria-busy={action.busy}
            aria-describedby="steer-hint"
            onChange={(e) => setText(e.target.value)}
            onSend={send}
            placeholder="Tell the agent something"
          />
        </div>
        <button className="btn lamp" type="button" disabled={!canSend} onClick={send} style={{ height: 44 }}>
          Send
        </button>
      </div>
      <div id="steer-hint" className="mono muted" style={{ fontSize: 11.5 }}>
        It reads this after its current step · Enter sends · Shift+Enter for a new line
      </div>
      {action.error && <div className="s-bell">{action.error}</div>}
    </div>
  );
}

// Every step ties on time so byTime keeps log order: some steps have no time, and log order is the true order.
export function StepLog({ steps, start, live, order, tail }: { steps: Step[]; start: number | null; live: boolean; order: TimeOrder; tail?: React.ReactNode }) {
  return (
    <>
      {order === "newest" && tail}
      {byTime(steps, () => null, order).map((s) => (
        <StepRow key={s.id} step={s} start={start} live={live} />
      ))}
      {order === "oldest" && tail}
    </>
  );
}

function StepRow({ step, start, live }: { step: Step; start: number | null; live: boolean }) {
  const time = (
    <span className="mono muted" style={{ fontSize: 11.5, width: 52, flexShrink: 0, paddingTop: 3 }}>
      {rel(step.at, start)}
    </span>
  );
  const wrap = (inner: React.ReactNode) => (
    <div style={{ display: "flex", gap: 14, padding: "9px 0", borderTop: "1px solid var(--line)" }}>
      {time}
      <div style={{ flexGrow: 1, minWidth: 0 }}>{inner}</div>
    </div>
  );
  switch (step.kind) {
    case "skill":
      return wrap(
        <span className={`run ${step.ok ? "ok" : "bad"}`}>
          skill {step.ok ? "✓" : "✕"} {step.skill}
        </span>,
      );
    case "text":
      return wrap(<Markdown text={step.text} />);
    case "you":
      return wrap(
        <div className="steer-said">
          <span className="mono">you</span>
          <Markdown text={step.text} breaks />
        </div>,
      );
    case "final":
      return wrap(
        <details
          open
          style={{
            border: `1px solid ${step.isError ? "var(--bad-border)" : "var(--ok-border)"}`,
            borderRadius: 6,
            padding: "10px 14px",
            background: "var(--bg)",
          }}
        >
          <summary style={{ cursor: "pointer" }} className="mono">
            <span className={step.isError ? "s-bell" : "s-pine"}>{step.isError ? "ended with an error" : "handoff"}</span>
          </summary>
          <div style={{ marginTop: 8 }}>
            <Markdown text={step.text} />
          </div>
        </details>,
      );
    case "tool": {
      const running = live && step.output === null;
      return wrap(
        <details>
          <summary className="mono" style={{ cursor: "pointer", fontSize: 13, display: "flex", gap: 10, alignItems: "center", listStyle: "none" }}>
            {running && (
              <span
                className="flame"
                style={{ width: 9, height: 13, borderRadius: "5px 5px 3px 3px", background: "var(--lamp)", display: "inline-block", flexShrink: 0 }}
              />
            )}
            <span style={{ color: step.isError ? "var(--bell-text)" : "var(--info)" }}>{step.name}</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{step.summary}</span>
            {step.children.length > 0 && (
              <span className="muted" style={{ fontSize: 11.5 }}>
                {step.children.length} steps
              </span>
            )}
            {step.isError && (
              <span className="s-bell" style={{ fontSize: 11.5 }}>
                error
              </span>
            )}
          </summary>
          {step.full && (
            <pre
              className="mono"
              style={{
                fontSize: 12,
                margin: "6px 0 0",
                padding: "6px 10px",
                borderLeft: "2px solid var(--btnline)",
                background: "var(--bg)",
                maxHeight: 320,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
              }}
            >
              {step.full}
            </pre>
          )}
          {step.diff && (
            <div
              className="mono"
              style={{
                fontSize: 12,
                marginTop: 6,
                borderLeft: "2px solid var(--btnline)",
                padding: "4px 10px",
                background: "var(--bg)",
                whiteSpace: "pre-wrap",
                overflowX: "auto",
              }}
            >
              {step.diff.old
                .split("\n")
                .slice(0, 12)
                .map((l, i) => (
                  <div key={`o${i}`} className="s-bell">
                    - {l}
                  </div>
                ))}
              {step.diff.new
                .split("\n")
                .slice(0, 12)
                .map((l, i) => (
                  <div key={`n${i}`} className="s-pine">
                    + {l}
                  </div>
                ))}
            </div>
          )}
          {step.children.length > 0 && (
            <div style={{ marginLeft: 12, borderLeft: "1px solid var(--line2)", paddingLeft: 12 }}>
              {step.children.map((c) => (
                <StepRow key={c.id} step={c} start={start} live={live} />
              ))}
            </div>
          )}
          {step.output !== null && (
            <pre
              className="mono"
              style={{
                fontSize: 12,
                margin: "6px 0 0",
                padding: "8px 10px",
                background: "var(--bg)",
                border: "1px solid var(--line2)",
                borderRadius: 4,
                maxHeight: 320,
                overflow: "auto",
                whiteSpace: "pre-wrap",
              }}
            >
              {step.output.length > 6000 ? `${step.output.slice(0, 6000)}\n… (${step.output.length - 6000} more characters)` : step.output || "(no output)"}
            </pre>
          )}
        </details>,
      );
    }
  }
}

function Meter({ label, value, max, text }: { label: string; value: number; max: number; text: string }) {
  const pct = Math.min(100, (value / Math.max(max, 1)) * 100);
  return (
    <div style={{ marginBottom: 12 }}>
      <div className="mono" style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
        <span className="muted">{label}</span>
        <span>{text}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        style={{ height: 6, background: "var(--line2)", borderRadius: 3, marginTop: 6 }}
      >
        <div style={{ width: `${pct}%`, height: 6, background: pct > 85 ? "var(--bell)" : "var(--lamp)", borderRadius: 3 }} />
      </div>
    </div>
  );
}

function EvidenceGrid({ runs, selected, onPick }: { runs: EvidenceRun[]; selected: number | null; onPick: (runId: number) => void }) {
  const labels = [...new Set(runs.map((r) => r.label))];
  if (!labels.length)
    return (
      <div className="muted" style={{ fontSize: 12.5 }}>
        No evidence captured yet.
      </div>
    );
  const cell = (label: string, at: "base" | "head") => {
    const r = runs.filter((x) => x.label === label && x.at === at).at(-1);
    if (!r) return <span className="run wait">—</span>;
    const ok = r.exitCode === 0 && !r.timedOut && !r.tampered;
    return (
      <button
        type="button"
        className={`run ${ok ? "ok" : "bad"}`}
        title={r.command}
        aria-label={`r${r.id} ${label} on ${at === "base" ? "trunk" : "head"}: ${r.tampered ? "tampered" : r.timedOut ? "timed out" : ok ? "passed" : `exit ${r.exitCode}`}. Show evidence`}
        aria-pressed={selected === r.id}
        onClick={() => onPick(r.id)}
        style={{ cursor: "pointer", background: selected === r.id ? "var(--panel)" : "transparent" }}
      >
        r{r.id} {r.tampered ? "tampered" : r.timedOut ? "timed out" : ok ? "✓" : `exit ${r.exitCode}`}
      </button>
    );
  };
  const shaOf = (at: "base" | "head") => runs.find((r) => r.at === at)?.sha.slice(0, 7) ?? "";
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: "JetBrains Mono, monospace", fontSize: 12.5 }}>
      <thead>
        <tr>
          {["check / scenario", `trunk ${shaOf("base")}`, `head ${shaOf("head")}`].map((h) => (
            <th key={h} scope="col" style={{ textAlign: "left", color: "var(--muted)", fontWeight: 400, padding: "4px 0" }}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {labels.map((l) => (
          <tr key={l} style={{ borderTop: "1px solid var(--line2)" }}>
            <td style={{ padding: "7px 8px 7px 0", wordBreak: "break-all" }}>{l}</td>
            <td>{cell(l, "base")}</td>
            <td>{cell(l, "head")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The order the agents worked on a unit, each linked, so the way from a worker to the verifier that sent it back is one click.
function AgentFlow({ d }: { d: AttemptDetail }) {
  const workSeq = d.unit.type === "plan" ? null : d.unit.seq;
  const story = useApi<UnitStory>(workSeq === null ? null : `/api/projects/${d.project.id}/units/${workSeq}/story`, {
    poll: d.attempt.state === "running" ? 4000 : undefined,
  });
  const agents = story.data?.agents ?? [];
  const at = agents.findIndex((x) => x.attemptId === d.attempt.id);
  if (workSeq === null || agents.length < 2 || at < 0) return null;
  const prev = agents[at - 1];
  const next = agents[at + 1];
  const hop = (x: (typeof agents)[number], arrow: string) => (
    <Link to={`/a/${x.attemptId}`} style={{ textDecoration: "none" }}>
      {arrow} <RoleLabel role={x.role} /> A{x.agentNo} <span className={`chip story-${x.tone}`}>{x.outcome}</span>
    </Link>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div className="mono" style={{ fontSize: 12.5, display: "flex", gap: 18, flexWrap: "wrap" }}>
        {prev ? hop(prev, "◂ before:") : <span className="muted">first agent on U{workSeq}</span>}
        {next ? hop(next, "next ▸") : <span className="muted">latest agent on U{workSeq}</span>}
      </div>
      <div
        className="mono"
        style={{ fontSize: 12, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}
        aria-label={`Agents that worked on U${workSeq}`}
      >
        <span className="muted">U{workSeq} flow</span>
        {agents.map((x, i) => (
          <span key={x.attemptId} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            {i > 0 && <span className="muted">→</span>}
            {x.attemptId === d.attempt.id ? (
              <b aria-current="step" style={{ borderBottom: "2px solid var(--lamp)" }}>
                A{x.agentNo} <RoleLabel role={x.role} />
              </b>
            ) : (
              <Link to={`/a/${x.attemptId}`} title={`${x.outcome}${x.counted ? "" : " · not counted"}`}>
                A{x.agentNo} <RoleLabel role={x.role} />
              </Link>
            )}
            <span className={`story-${x.tone}`} title={x.outcome}>
              {x.tone === "pine" ? "✓" : x.tone === "bell" ? "✗" : x.outcome === "running" ? <RunningDot /> : "·"}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

function statusOf(d: AttemptDetail, now: number, lastActivity: string | null): { text: string; tone: string } {
  const a = d.attempt;
  const lower = roleOf(d.unit.type, d.attempt.harness, d.attempt.n, d.attempt.role);
  const role = lower[0]!.toUpperCase() + lower.slice(1);
  const took = a.startedAt && a.endedAt ? duration(Date.parse(a.endedAt) - Date.parse(a.startedAt)) : "";
  switch (a.state) {
    case "running":
      return {
        text: `${role} running for ${a.startedAt ? duration(now - Date.parse(a.startedAt)) : "a moment"}.${lastActivity ? ` Now: ${lastActivity}` : ""}`,
        tone: "lamp",
      };
    case "queued":
      return { text: `Queued${d.waiting ? `: ${d.waiting}` : ""}.`, tone: "muted" };
    case "handed_off":
      return {
        text: `Handed off${a.handoffStatus ? `: ${a.handoffStatus}` : ""} after ${took}.${a.missingSkills.length ? ` Skipped ${a.missingSkills.join(", ")}, so the unit is stuck.` : ""}`,
        tone: a.missingSkills.length || a.handoffStatus === "stuck" ? "bell" : a.handoffStatus === "done" ? "pine" : "info",
      };
    case "failed":
      if (a.resumesAttemptId && !a.sessionId)
        return { text: "Could not resume the earlier session, so yagura started a fresh try. This one did not count as a try.", tone: "muted" };
      return { text: `Failed${a.failureMode ? ` (${a.failureMode})` : ""} after ${took}.`, tone: "bell" };
    case "stopped":
      return { text: `Stopped by an operator${a.stopNote ? `: ${a.stopNote}` : ""}.`, tone: "muted" };
  }
}

const PROMPT_ROLE: Record<string, string> = { plan: "planner", work: "worker" };

function UnitAttempts({ unit, currentId }: { unit: AttemptDetail["unit"]; currentId: number }) {
  const visible: Attempt[] = [];
  const finished: Attempt[] = [];
  for (const attempt of unit.attempts) {
    if (attempt.id === currentId || attempt.state === "queued" || attempt.state === "running") visible.push(attempt);
    else finished.push(attempt);
  }
  const key = `unit.${unit.id}.agents.finished`;
  const row = (attempt: Attempt) => (
    <div key={attempt.id} className="mono" style={{ fontSize: 12.5, lineHeight: 1.9 }}>
      {attempt.id === currentId ? (
        <span className={attempt.state === "running" ? "s-lamp" : undefined}>
          A{attempt.agentNo} · {attempt.state} (this one)
        </span>
      ) : (
        <Link to={`/a/${attempt.id}`}>
          A{attempt.agentNo} · {attempt.state}
          {attempt.resumesAttemptId ? " · resumed" : ""}
          {attempt.missingSkills.length ? ` · skipped ${attempt.missingSkills.join(", ")}` : attempt.failureMode ? ` · ${attempt.failureMode}` : ""}
        </Link>
      )}
    </div>
  );
  return (
    <div>
      <h2 className="h2">Agents on U{unit.seq}</h2>
      <div style={{ marginTop: 6 }}>{visible.map(row)}</div>
      <CollapsibleSection key={key} storageKey={key} title="Finished" count={finished.length}>
        {finished.map(row)}
      </CollapsibleSection>
    </div>
  );
}

export function Agent({ attemptId }: { attemptId: number }) {
  const projectName = useProjectName();
  const now = useNow(1000);
  // A session's usage records no event, so a running attempt is refetched to keep its context current.
  const [running, setRunning] = useState(false);
  const { data: d, error } = useApi<AttemptDetail>(`/api/attempts/${attemptId}`, { poll: running ? 3000 : undefined });
  useEffect(() => setRunning(d?.attempt.state === "running"), [d]);
  const live = d?.attempt.state === "running" || d?.attempt.state === "queued";
  const lines = useLog(`/api/attempts/${attemptId}`, !!live);
  const timeline = useMemo(() => buildTimeline(lines), [lines]);
  const [stopping, setStopping] = useState(false);
  const [order, flip] = useTimeOrder();
  const [view, setView] = useState<"log" | "diff" | "run">("log");
  const [picked, setPicked] = useState<number | null>(null);
  const action = useAction();
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!d)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading…
      </main>
    );
  const a = d.attempt;
  const u = d.unit;
  const role = roleOf(u.type, d.attempt.harness, d.attempt.n, d.attempt.role);
  const byYagura = d.recordedFrom ? (
    <>
      yagura recorded the review fixes that <Link to={`/a/${d.recordedFrom.id}`}>A{d.recordedFrom.agentNo}</Link> (a worker, in U{d.recordedFrom.unitSeq})
      committed as this unit's try, so the verifier can check that head. No agent ran here: look at A{d.recordedFrom.agentNo} for the work.
    </>
  ) : a.harness === "yagura-proof" ? (
    "yagura ran this proof itself, with no agent: the pack's doctor, deploy, checks, and teardown on the pack's own head. Its runs are in the grid."
  ) : a.harness === "yagura-rebase" ? (
    "yagura rebased the verified head onto the moved trunk; the patch changed, so this head is verified again. No agent ran."
  ) : a.harness === "yagura-repin" ? (
    "yagura moved this change's pinned test versions of its sources to their current versions (the upstream landed and was released, or was published again); the new head is verified again. No agent ran."
  ) : null;
  const status = statusOf(d, now, timeline.lastActivity);
  const start = a.startedAt ? Date.parse(a.startedAt) : timeline.startedAt;
  const elapsed = a.startedAt ? (a.endedAt ? Date.parse(a.endedAt) : now) - Date.parse(a.startedAt) : 0;
  const ctxPeak = contextShown(a.contextPeak, timeline.contextPeak);
  const window = d.contextWindow;
  const tabs: { key: "log" | "diff" | "run"; label: string }[] = [
    { key: "log", label: "Log" },
    ...(u.type !== "plan" ? [{ key: "diff" as const, label: "Diff" }] : []),
    ...(picked !== null ? [{ key: "run" as const, label: `Evidence r${picked}` }] : []),
  ];
  const briefGoal = d.brief ? /## GOAL\n([\s\S]*?)\n##/.exec(d.brief)?.[1]?.trim() : null;
  const acceptCount = d.brief
    ? (/## ACCEPTANCE\n([\s\S]*?)\n##/
        .exec(d.brief)?.[1]
        ?.split("\n")
        .filter((l) => l.startsWith("- ")).length ?? 0)
    : 0;
  return (
    <main>
      <PageHead className="wide">
        <div className="mono muted" style={{ fontSize: 12.5 }}>
          <Link to={`/p/${u.projectId}`} style={{ textDecoration: "none" }}>
            {projectName(u.projectId)}
          </Link>{" "}
          / <Link to={`/p/${u.projectId}/u/${u.seq}`}>U{u.seq}</Link> / <RoleLabel role={role} /> A{a.agentNo}
          {a.resumesAttemptId && (
            <>
              {" "}
              · resumes <Link to={`/a/${a.resumesAttemptId}`}>A{u.attempts.find((x) => x.id === a.resumesAttemptId)?.agentNo ?? "?"}</Link>
            </>
          )}
          {u.type !== "plan" && (
            <>
              {" "}
              · <Link to={`/p/${u.projectId}/u/${u.seq}?tab=code`}>the code it changed →</Link>
            </>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 16, flexWrap: "wrap" }}>
          <h1 className="serif" style={{ margin: 0, fontSize: 28, fontWeight: 600, flex: "1 1 480px", minWidth: 0, lineHeight: 1.3 }}>
            <Inline text={u.title} />
          </h1>
          {a.state === "running" && !stopping && (
            <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
              <button className="btn" type="button" disabled={action.busy} onClick={() => action.run(() => api(`/api/attempts/${a.id}/stop`, { body: {} }))}>
                Stop
              </button>
              <button className="btn" type="button" onClick={() => setStopping(true)}>
                Stop with a note
              </button>
            </div>
          )}
        </div>
        <div className={`s-${status.tone}`} style={{ fontSize: 14 }}>
          {a.state === "running" && <RunningDot />}
          {status.text}
        </div>
      </PageHead>
      <section
        className="agent-pad"
        style={{ paddingBlock: "0 14px", display: "flex", flexDirection: "column", gap: 8, borderBottom: "1px solid var(--line)" }}
      >
        {stopping && (
          <NoteForm
            label="Stop"
            placeholder="What should the next attempt do differently?"
            submit={(note) => api(`/api/attempts/${a.id}/stop`, { body: { note } })}
            onDone={() => setStopping(false)}
          />
        )}
        <AgentFlow d={d} />
        <div className="facts">
          <span>
            <b>{byYagura ? "run by yagura, no agent" : modelName(a.model ?? timeline.model)}</b>
            {a.pluginVersions.pstack ? ` · pstack ${a.pluginVersions.pstack}` : ""}
          </span>
          {a.harness === "codex" && d.codexSandboxProfile && <span>Codex sandbox: {d.codexSandboxProfile}</span>}
          {a.startedAt && (
            <span title="When this agent was working">
              <b>{when(a.startedAt, a.endedAt)}</b>
              {!a.endedAt && " · running"}
            </span>
          )}
          <span>
            try {a.n} of {u.maxAttempts}
          </span>
          {a.branch && <span>{a.branch}</span>}
          {a.skills.length > 0 && (
            <span>
              {a.harness === "codex" ? "skills supplied" : "skills loaded"}: {a.skills.join(", ")}
            </span>
          )}
          {a.guidanceSha && (
            <span title="The version of this role's guidance this run got; the Prompts page shows each version">
              guidance <Link to={`/p/${u.projectId}/prompts?role=${a.role ?? PROMPT_ROLE[u.type] ?? u.type}`}>{a.guidanceSha}</Link>
            </span>
          )}
          {a.notesSha && (
            <span title="The version of the project's standing notes this run got; the Prompts page shows each version">
              notes <Link to={`/p/${u.projectId}/prompts?role=${a.role ?? PROMPT_ROLE[u.type] ?? u.type}`}>{a.notesSha}</Link>
            </span>
          )}
        </div>
        {action.error && <div className="s-bell">{action.error}</div>}
      </section>
      <div style={{ display: "flex", flexWrap: "wrap", background: "var(--bg2)", minHeight: "70vh" }}>
        <section aria-labelledby="log" className="agent-log" style={{ flex: "1 1 600px", minWidth: 0, paddingBlock: "10px 48px" }}>
          <div className="hub-tabs" role="tablist" aria-label="What to show">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                id={t.key === "log" ? "log" : undefined}
                aria-selected={view === t.key}
                className={view === t.key ? "on" : ""}
                onClick={() => setView(t.key)}
              >
                {t.label}
              </button>
            ))}
            {view === "log" && (
              <span className="mono muted" style={{ fontSize: 12 }}>
                {live ? "live · " : ""}
                {timeline.steps.length} steps
              </span>
            )}
            {view === "log" && timeline.steps.length > 1 && <OrderToggle order={order} onFlip={flip} />}
          </div>
          {view === "log" && (
            <>
              {!timeline.steps.length && (
                <div className="empty">{live ? "Waiting for the agent's first words…" : byYagura ? byYagura : "No log was recorded."}</div>
              )}
              <StepLog
                steps={timeline.steps}
                start={start}
                live={!!live}
                order={order}
                tail={a.state === "running" && !byYagura && <SteerBox attemptId={a.id} />}
              />
            </>
          )}
          {view === "diff" && <DiffView attemptId={a.id} />}
          {view === "run" && picked !== null && <RunView runId={picked} />}
        </section>
        <aside className="agent-side">
          <div>
            <Meter label="context" value={ctxPeak} max={window} text={`${contextUsed(ctxPeak, tokens)} of ${tokens(window)}`} />
            <Meter label="timebox" value={elapsed} max={d.timeboxSeconds * 1000} text={`${duration(elapsed)} of ${duration(d.timeboxSeconds * 1000)}`} />
          </div>
          {d.kept.map((k) => (
            <div key={k.leaseId}>
              <h2 className="h2">Kept slot</h2>
              <div style={{ fontSize: 13, marginTop: 6 }}>
                {k.reason}. Deleted at {clock(k.until)} unless you delete it first.
              </div>
              {slotLine(k) && (
                <div className="mono" style={{ fontSize: 12, marginTop: 4, wordBreak: "break-all" }}>
                  {slotLine(k)}
                </div>
              )}
              <button
                className="btn sm"
                type="button"
                style={{ marginTop: 6 }}
                disabled={action.busy}
                onClick={() => void action.run(() => api(`/api/leases/${k.leaseId}/delete-kept`, { body: {} }))}
              >
                Delete now
              </button>
            </div>
          ))}
          <div>
            <h2 className="h2">{a.resumesAttemptId ? "Resumed" : "Brief"}</h2>
            {a.resumesAttemptId ? (
              <div style={{ fontSize: 13.5, marginTop: 6 }}>
                Same session, worktree, and branch as A{u.attempts.find((x) => x.id === a.resumesAttemptId)?.agentNo ?? "?"}; yagura sent the rejection and its
                findings instead of a new brief.
              </div>
            ) : (
              <>
                {briefGoal && <div style={{ fontSize: 13.5, marginTop: 6 }}>{briefGoal.split("\n")[0]}</div>}
                <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                  {acceptCount ? `${acceptCount} acceptance lines` : ""}
                </div>
                {u.notes.length > 0 && (
                  <div style={{ fontSize: 13, marginTop: 4 }} className="s-lamp">
                    Notes: {u.notes.join(" / ")}
                  </div>
                )}
              </>
            )}
            {d.brief && (
              <details style={{ marginTop: 6 }}>
                <summary className="mono" style={{ fontSize: 12, cursor: "pointer", color: "var(--amber)" }}>
                  {a.resumesAttemptId ? "what yagura sent" : "the whole brief"}
                </summary>
                <pre
                  className="mono"
                  style={{ fontSize: 11.5, whiteSpace: "pre-wrap", maxHeight: 420, overflow: "auto", background: "var(--bg2)", padding: 10, borderRadius: 4 }}
                >
                  {d.brief}
                </pre>
              </details>
            )}
          </div>
          {u.type !== "plan" && (
            <div>
              <h2 className="h2">Recorded runs</h2>
              <div className="muted" style={{ fontSize: 12.5, margin: "4px 0 6px" }}>
                runs this agent recorded with yagura evidence run
              </div>
              <EvidenceGrid
                runs={d.runs}
                selected={view === "run" ? picked : null}
                onPick={(id) => {
                  setPicked(id);
                  setView("run");
                }}
              />
            </div>
          )}
          <UnitAttempts unit={u} currentId={a.id} />
        </aside>
      </div>
    </main>
  );
}

export function UnitAgent({ projectId, seq, n }: { projectId: string; seq: number; n: number | null }) {
  const projectName = useProjectName();
  const { data, error } = useApi<ProjectDetail>(`/api/projects/${projectId}`);
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!data)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading…
      </main>
    );
  const unit = data.units.find((u) => u.seq === seq);
  const attempt = unit && (n ? unit.attempts.find((a) => a.n === n) : (unit.attempts.find((a) => a.state === "running") ?? unit.attempts.at(-1)));
  if (!unit)
    return (
      <main style={{ padding: 36 }}>
        No U{seq} in {projectName(projectId)}.
      </main>
    );
  if (!attempt)
    return (
      <main style={{ padding: 36 }}>
        <h1 className="serif">
          U{seq}: <Inline text={unit.title} />
        </h1>
        <p className="muted">No agent has run for this unit yet ({unit.state}).</p>
        <Link to={`/p/${projectId}`}>Back to {projectName(projectId)}</Link>
      </main>
    );
  return <Agent key={attempt.id} attemptId={attempt.id} />;
}

export function AgentByNo({ projectId, agentNo }: { projectId: string; agentNo: number }) {
  const projectName = useProjectName();
  const { data, error } = useApi<ProjectDetail>(`/api/projects/${projectId}`);
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!data)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading…
      </main>
    );
  const attempt = data.units.flatMap((u) => u.attempts).find((a) => a.agentNo === agentNo);
  return attempt ? (
    <Agent attemptId={attempt.id} />
  ) : (
    <main style={{ padding: 36 }}>
      No agent A{agentNo} in {projectName(projectId)}.
    </main>
  );
}
