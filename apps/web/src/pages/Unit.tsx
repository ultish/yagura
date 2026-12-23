import { useProjectName, useRefName } from "../lib/project-names";
import { answerLabels, groupGates } from "../lib/gates";
import { actionEntries } from "../lib/actions";
import { proofLine } from "../lib/proof";
import { Info } from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import type { RepoAt } from "./Repo";
import type { UnitState } from "@yagura/core";
import { api, useApi, useNow, useQuery, type RequestLink, type StoryEntry, type StoryLine, type UnitCode, type UnitStory } from "../api";
import { ReadRequest } from "../ui/ReadRequest";
import { clip, clock, duration, modelName, tokens } from "../lib/format";
import { Inline } from "../lib/markdown";
import { byTime, type TimeOrder } from "../lib/sort";
import { OrderToggle, useTimeOrder } from "../ui/OrderToggle";
import { buildTimeline } from "../lib/timeline";
import { unitActions, unitTone } from "../lib/units";
import { StateMap } from "../scene/StateMap";
import { RoleIcon } from "../ui/RoleIcon";
import { FACTS, useMediaQuery } from "../lib/media";
import { GuideNotice } from "../ui/GuideNotice";
import { UnitSpec } from "../ui/UnitSpec";
import { Slideout } from "../ui/Slideout";
import { ScreensTab, ShotStrip, useShots } from "../ui/Shots";
import { AskWatch } from "../ui/AskWatch";
import { DropButton } from "../ui/DropButton";
import { Link } from "../ui/Link";
import { PageHead, usePinnedHeight } from "../ui/PageHead";
import { RunningDot } from "../ui/Running";
import { DisagreeButton, DisagreeForm as Disagreement } from "../ui/Disagree";
import { DismissGate, NoteForm, useAction } from "../ui/rows";
import { useLog } from "./Agent";

const RepoBrowser = lazy(() => import("./Repo"));

const JUDGMENT: Record<string, string> = { chose: "choice", noted: "note" };

function Line({ l }: { l: StoryLine }) {
  return (
    <li className="story-line">
      <Inline text={l.text} />
      {l.checks.map((c, i) =>
        c.ok ? (
          <span key={i} className="story-check s-pine" title={c.text}>
            ✓
          </span>
        ) : (
          <span key={i} className="story-check s-bell">
            ✗ <Inline text={c.text} />
          </span>
        ),
      )}
      {JUDGMENT[l.kind] && <span className="story-judgment">{JUDGMENT[l.kind]}</span>}
      {l.disagreements.map((d) => (
        <div key={d.id} className="story-disagreed">
          You disagreed: {d.reason}
          {d.state === "open" && " · the project lead will plan a follow-up"}
          {d.action === "fix" && " · sent to this unit to fix"}
          {d.action === "note" && " · later judges on this repo will see it"}
        </div>
      ))}
    </li>
  );
}

export function DisagreeForm({ projectId, seq, entry, onDone }: { projectId: string; seq: number; entry: StoryEntry; onDone: () => void }) {
  const first = entry.lines.find((l) => l.kind === "chose" || l.kind === "noted") ?? entry.lines[0]!;
  return <Disagreement unit={{ projectId, seq }} options={entry.lines.map((l) => ({ ref: l.ref, text: l.text }))} initial={first.ref} onDone={onDone} />;
}

function Entry({
  story,
  entry,
  picked,
  onPick,
  reload,
}: {
  story: UnitStory;
  entry: StoryEntry;
  picked: UnitState | null;
  onPick: (s: UnitState) => void;
  reload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const a = entry.attempt;
  const dot = entry.actor === "person" ? "you" : entry.actor === "yagura" ? "yagura" : "agent";
  const fit = picked ? (entry.state === picked ? " lit" : " dim") : "";
  return (
    <li className={`story-entry ${dot}${fit}`}>
      <button
        type="button"
        className="story-time mono"
        onClick={() => entry.state && onPick(entry.state)}
        title={entry.state ? `Show ${entry.state} on the graph` : undefined}
      >
        {new Date(entry.at).toTimeString().slice(0, 8)}
      </button>
      <div className="story-body">
        <div className="story-head">
          <span className="story-who">
            <RoleIcon role={entry.actor} />
            <b>{entry.who}</b>
            {a && entry.actor !== "person" && (
              <>
                {` · A${a.agentNo}`}
                {a.model && ` · ${modelName(a.model)}`} · ${a.costUsd.toFixed(2)}
              </>
            )}
          </span>
          {entry.status && (
            <span className={`chip story-${entry.status.tone}`}>
              {entry.status.text === "working" && <RunningDot />}
              {entry.status.text}
            </span>
          )}
          {a && (
            <Link className="story-open" to={`/a/${a.id}`}>
              open agent →
            </Link>
          )}
        </div>
        {entry.body && (
          <div className={entry.actor === "person" ? "story-text story-said" : "story-text"}>
            <Inline text={entry.body} />
          </div>
        )}
        {entry.lines.length > 0 && (
          <ul className="story-lines">
            {entry.lines.map((l) => (
              <Line key={l.ref} l={l} />
            ))}
          </ul>
        )}
        {entry.folded && (
          <details className="story-fold">
            <summary>{entry.folded.summary}</summary>
            <ul>
              {entry.folded.items.map((t) => (
                <li key={t}>
                  <Inline text={t} />
                </li>
              ))}
            </ul>
          </details>
        )}
        {entry.detail && (
          <details className="story-fold">
            <summary>The whole error</summary>
            <pre>{entry.detail}</pre>
          </details>
        )}
        {entry.lines.length > 0 && entry.actor !== "yagura" && !open && (
          <div>
            <DisagreeButton onClick={() => setOpen(true)} />
          </div>
        )}
        {open && (
          <DisagreeForm
            projectId={story.projectId}
            seq={story.unit.seq}
            entry={entry}
            onDone={() => {
              setOpen(false);
              reload();
            }}
          />
        )}
      </div>
    </li>
  );
}

function Timeline({
  story,
  picked,
  onPick,
  reload,
  order,
}: {
  story: UnitStory;
  picked: UnitState | null;
  onPick: (s: UnitState | null) => void;
  reload: () => void;
  order: TimeOrder;
}) {
  const items: React.ReactNode[] = [];
  let round = 0;
  for (const [i, e] of story.entries.entries()) {
    if (e.round !== round && e.round > 0) {
      const r = story.rounds[e.round - 1];
      if (r)
        items.push(
          <li key={`r${r.n}`} className="story-round" aria-label={r.text}>
            <span />
            <span>{r.text}</span>
          </li>,
        );
    }
    round = e.round;
    items.push(<Entry key={`${e.id}-${i}`} story={story} entry={e} picked={picked} onPick={onPick} reload={reload} />);
  }
  if (order === "newest") items.reverse();
  return (
    <>
      <div className="timeline-head">
        <h2 className="serif">Timeline</h2>
        {picked && (
          <button type="button" className="btn sm" onClick={() => onPick(null)}>
            Showing {picked} · show all
          </button>
        )}
      </div>
      <div className="story-legend">
        <span>
          <span className="s-pine">✓</span> checked by yagura against runs it recorded
        </span>
        <span>
          <span className="story-judgment">choice</span> <span className="story-judgment">note</span> judgment nobody checked
        </span>
      </div>
      {items.length ? <ol className="story-ledger plain-list">{items}</ol> : <div className="muted">Nothing has happened on U{story.unit.seq} yet.</div>}
    </>
  );
}

function activeAttempt(attempt: UnitStory["agents"][number]) {
  return attempt.state === "running" || attempt.state === "queued";
}

function AgentTable({ agents }: { agents: UnitStory["agents"] }) {
  return (
    <div className="hub-table-wrap">
      <table className="hub-table hub-cards">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Role</th>
            <th>Harness</th>
            <th>Outcome</th>
            <th>Started</th>
            <th>Took</th>
            <th className="num">Context</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => (
            <tr key={a.attemptId} className={a.counted || activeAttempt(a) ? undefined : "dim"}>
              <td data-label="Agent">
                <Link className="agent-link" to={`/a/${a.attemptId}`}>
                  A{a.agentNo}
                </Link>
                {a.shared && <div className="muted hub-small">also planned other units</div>}
              </td>
              <td data-label="Role">{a.role}</td>
              <td className="mono" data-label="Harness">
                {a.harnesses?.join(" → ") ?? "—"}
              </td>
              <td data-label="Outcome">
                <span className={`chip story-${a.tone}`}>
                  {a.state === "running" && <RunningDot />}
                  {a.counted || activeAttempt(a) ? a.outcome : `${a.outcome} · not counted`}
                </span>
                {a.note && (
                  <div className="muted hub-small">
                    <Inline text={clip(a.note.split("\n")[0]!, 160)} />
                  </div>
                )}
              </td>
              <td className="mono nowrap" data-label="Started">
                {a.startedAt ? clock(a.startedAt) : "—"}
              </td>
              <td className="mono nowrap" data-label="Took">
                {a.startedAt && a.endedAt ? duration(Date.parse(a.endedAt) - Date.parse(a.startedAt)) : "—"}
              </td>
              <td className="num mono" data-label="Context">
                {a.contextPeak > 0 ? tokens(a.contextPeak) : "–"}
              </td>
              <td className="num mono" data-label="Cost">
                ${a.costUsd.toFixed(2)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AgentsTab({ story, order }: { story: UnitStory; order: TimeOrder }) {
  if (!story.agents.length) return <div className="muted">No agent has worked on U{story.unit.seq} yet.</div>;
  const ordered = byTime(story.agents, (a) => a.startedAt, order);
  const total = story.agents.reduce((cost, a) => cost + a.costUsd, 0);
  return (
    <div>
      <AgentTable agents={ordered} />
      <p className="muted hub-small">
        Total <span className="mono">${total.toFixed(2)}</span>
      </p>
      <p className="muted hub-small">Dimmed rows did not count against the unit's tries.</p>
    </div>
  );
}

function DependenciesTab({ story }: { story: UnitStory }) {
  const refName = useRefName();
  if (!story.dependencies.length) return <p className="muted">No unit comes before or after this one.</p>;
  return (
    <div className="hub-table-wrap">
      <table className="hub-table">
        <thead>
          <tr>
            <th>Unit</th>
            <th>Direction</th>
            <th>State</th>
          </tr>
        </thead>
        <tbody>
          {story.dependencies.map((e) => (
            <tr key={`${e.direction}${e.other.id}`}>
              <td>
                <Link to={`/p/${e.other.projectId}/u/${e.other.seq}`}>
                  {refName(e.other.name)}
                  {e.other.repoId ? ` · ${e.other.repoId}` : ""}
                </Link>
                <div className="muted">{clip(e.other.title, 70)}</div>
              </td>
              <td>{e.direction === "needs" ? `U${story.unit.seq} needs it merged first` : `waits for U${story.unit.seq}`}</td>
              <td>
                <span className={`chip story-${e.state.tone}`}>{e.state.text}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodeTab({ story }: { story: UnitStory }) {
  const u = story.unit;
  const { data, error } = useApi<{ code: UnitCode | null }>(u.repoId ? `/api/projects/${story.projectId}/units/${u.seq}/code` : null);
  if (!u.repoId) return <div className="muted">U{u.seq} does not change a repo.</div>;
  if (error) return <div className="s-bell">{error}</div>;
  if (!data) return <div className="muted">Loading…</div>;
  const code = data.code;
  if (!code) return <div className="muted">No commits on the branch yet.</div>;
  const at: RepoAt =
    code.source === "merged"
      ? { change: code.commit.sha, from: `${story.projectId}/${u.seq}` }
      : { change: code.commit.sha, ref: code.commit.sha, base: code.base, branch: code.branch ?? undefined, from: `${story.projectId}/${u.seq}` };
  const full = `/r/${u.repoId}?${Object.entries(at)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&")}`;
  return (
    <>
      <div className="hub-actions">
        <span className="muted hub-small">
          {code.source === "merged" ? (
            <>
              The merge, <span className="mono">{code.commit.sha.slice(0, 7)}</span>, against {story.base ?? "its base"} before it.
            </>
          ) : (
            <>
              Not merged yet: branch <span className="mono">{code.branch}</span> at <span className="mono">{code.commit.sha.slice(0, 7)}</span>, against where
              it left {story.base ?? "its base"}.
            </>
          )}
        </span>
        <Link className="btn sm" to={full}>
          Open it full size
        </Link>
      </div>
      <Suspense fallback={<div className="muted">Loading the editor…</div>}>
        <RepoBrowser key={code.commit.sha} id={u.repoId} at={at} embedded />
      </Suspense>
    </>
  );
}

function splitFinding(text: string): [string, string] {
  const m = /^(.+?\.)\s+(?=[A-Z`(])/s.exec(text);
  return m ? [m[1]!, text.slice(m[0].length)] : [text, ""];
}

function ScopeCard({ scope }: { scope: NonNullable<UnitStory["scope"]> }) {
  const kept = new Map(scope.next.map((k) => [k.from, k.text]));
  return (
    <div className="scope-card" role="group" aria-label="Proposed change to what this unit must deliver">
      <div className="scope-col">
        <h3>Now</h3>
        <ol>
          {scope.old.map((o, i) => (
            <li key={i} className={kept.has(i + 1) ? (kept.get(i + 1) === o ? "" : "scope-reworded") : "scope-dropped"}>
              {o}
            </li>
          ))}
        </ol>
      </div>
      <div className="scope-col">
        <h3>If you agree</h3>
        <ol>
          {scope.next.map((k) => (
            <li key={k.from} className={k.text === scope.old[k.from - 1] ? "" : "scope-reworded"}>
              {k.text}
            </li>
          ))}
        </ol>
        {scope.dropped.length > 0 && (
          <p className="muted">
            The planner then gives {scope.dropped.length === 1 ? "the outcome cut" : `the ${scope.dropped.length} outcomes cut`} to another unit.
          </p>
        )}
      </div>
    </div>
  );
}

function GateAnswer({ gate, labels, reload }: { gate: UnitStory["gates"][number] & { ids: number[] }; labels: string[]; reload: () => void }) {
  const [text, setText] = useState("");
  const action = useAction();
  const answer = (a: string) => action.run(() => Promise.all(gate.ids.map((id) => api(`/api/gates/${id}/answer`, { body: { answer: a } }))).then(reload));
  if (gate.options.length)
    return (
      <>
        {gate.options.map((o, i) => (
          <button key={o} className={`btn${i === 0 ? " lamp" : ""}`} type="button" title={o} disabled={action.busy} onClick={() => answer(o)}>
            {labels[i]}
          </button>
        ))}
        <DismissGate id={gate.ids} onDone={reload} />
        {action.error && <span className="s-bell">{action.error}</span>}
      </>
    );
  return (
    <form
      className="unit-now-actions"
      style={{ flex: "1 1 100%", marginTop: 0 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) answer(text.trim());
      }}
    >
      <label className="unit-answer">
        Your answer to the unit lead
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Say what it should do" />
      </label>
      <button className="btn lamp" type="submit" disabled={action.busy || !text.trim()}>
        Send
      </button>
      <DismissGate id={gate.ids} onDone={reload} />
      {action.error && <span className="s-bell">{action.error}</span>}
    </form>
  );
}

function NoteBox({ story, reload, answering }: { story: UnitStory; reload: () => void; answering: boolean }) {
  const [text, setText] = useState("");
  const [said, setSaid] = useState<string | null>(null);
  const action = useAction();
  const u = story.unit;
  const base = `/api/projects/${story.projectId}/units/${u.seq}`;
  const canRetry = u.state === "stuck" && !story.running;
  const add = (narrow = false) =>
    action.run(async () => {
      const r = await api<{ note: { delivery: { text: string } } }>(`${base}/tell`, { body: { note: text, narrow } });
      setSaid(r.note.delivery.text);
      setText("");
      reload();
    });
  const retry = () =>
    action.run(async () => {
      await api(`${base}/retry`, { body: { note: text } });
      setSaid(text.trim() ? "Saved for the next agent, and the unit is waiting to run again." : "The unit is waiting to run again.");
      setText("");
      reload();
    });
  return (
    <div className="unit-notes">
      {/* The lead's open question has its own answer box above; a second box for the same unit would leave it unclear who a message goes to. */}
      {!answering && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void add();
          }}
        >
          <label htmlFor="unit-note">Tell the unit lead</label>
          <textarea
            id="unit-note"
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Anything the unit lead should know or do, for example: the command is `pnpm run codegen`, or: this is taking too many rounds. It decides what the worker and judge are told."
          />
          <div className="unit-notes-actions">
            <button className="btn sm lamp" type="submit" disabled={action.busy || !text.trim()}>
              Send to the unit lead
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={action.busy || !text.trim()}
              onClick={() => void add(true)}
              title="The unit lead proposes a narrower acceptance; you approve the exact outcomes before anything changes."
            >
              Narrow scope
            </button>
            {canRetry && (
              <button className="btn sm" type="button" disabled={action.busy} onClick={() => void retry()}>
                Retry{text.trim() ? " with this note" : ""}
              </button>
            )}
          </div>
          {action.error && <p className="s-bell">{action.error}</p>}
          {said && !action.error && <p role="status">{said}</p>}
        </form>
      )}
      {story.notes.length > 0 && (
        <ul className="unit-notes-list" aria-label="Notes on this unit">
          {story.notes.map((n) => (
            <li key={n.id}>
              <pre>{n.body}</pre>
              <span className="unit-notes-state">
                {clock(n.createdAt)} · {n.delivery.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AutoMerge({ story, base, reload }: { story: UnitStory; base: string; reload: () => void }) {
  const action = useAction();
  const on = story.autoMerge;
  const toggle = () => action.run(() => api(`${base}/auto-merge`, { body: { enabled: !on } }).then(reload));
  return (
    <div className="unit-now-actions">
      <button className="btn" type="button" aria-pressed={!!on} disabled={action.busy} onClick={toggle}>
        {on ? "Cancel auto" : "Auto-merge"}
      </button>
      {action.error && <span className="s-bell">{action.error}</span>}
    </div>
  );
}

function RunNext({ base, marked, reload }: { base: string; marked: boolean; reload: () => void }) {
  const action = useAction();
  return (
    <>
      <button
        className="btn"
        type="button"
        disabled={action.busy}
        onClick={() => action.run(() => api(`${base}/run-next`, { body: { enabled: !marked } }).then(reload))}
      >
        {marked ? "Run in order" : "Run next"}
      </button>
      {action.error && <span className="s-bell">{action.error}</span>}
    </>
  );
}

type Form = "retry" | "stop" | "hold" | "release" | "disagree" | null;

export function StatusCard({ story, tone, reload, shots }: { story: UnitStory; tone: string; reload: () => void; shots?: ReactNode }) {
  const [form, setForm] = useState<Form>(null);
  const u = story.unit;
  const base = `/api/projects/${story.projectId}/units/${u.seq}`;
  // A work unit is retried and asked about from the note box; only a planning round keeps its own Retry.
  const actions = unitActions(u, story.gates.length, !!story.running).filter((a) => a !== "ask-lead" && (a !== "retry" || u.type === "plan"));
  const done = () => {
    setForm(null);
    reload();
  };
  const role = story.running?.role.toLowerCase() ?? "agent";
  const offersAutoMerge = !!story.autoMerge || (u.state === "ready" && story.gates.some((g) => g.kind === "land"));
  const gates = groupGates(story.gates);
  const gateLabels = answerLabels(gates);
  const entries = actionEntries({
    actions,
    planning: u.type === "plan",
    role,
    gates,
    request: story.pr,
    autoMerge: story.autoMerge,
    offersAutoMerge,
  });
  const lines = story.entries.flatMap((e) => e.lines.map((l) => ({ ref: l.ref, text: l.text })));
  return (
    <section className={`unit-now tone-${tone}`} aria-label="Now">
      <h2>{story.now.headline}</h2>
      {story.now.detail.map((d, i) => {
        if (!d.startsWith("• ")) {
          return (
            <p key={i}>
              <Inline text={d} />
            </p>
          );
        }
        const [head, rest] = splitFinding(d.slice(2));
        return rest ? (
          <details key={i} className="finding">
            <summary>
              <Inline text={head} />
            </summary>
            <p>
              <Inline text={rest} />
            </p>
          </details>
        ) : (
          <p key={i} className="finding">
            <Inline text={head} />
          </p>
        );
      })}
      {story.scope && !form && <ScopeCard scope={story.scope} />}
      {form === "retry" && (
        <NoteForm
          label={u.type === "plan" ? "Plan again" : "Retry"}
          placeholder={u.type === "plan" ? "Why plan again? (optional)" : "What should the next try do differently? (optional)"}
          submit={(note) => api(`${base}/retry`, { body: { note } })}
          onDone={done}
        />
      )}
      {form === "stop" && story.running && (
        <NoteForm
          label={`Stop the ${role}`}
          placeholder="Note for whoever picks it up (optional)"
          submit={(note) => api(`/api/attempts/${story.running!.attemptId}/stop`, { body: { note: note || null } })}
          onDone={done}
        />
      )}
      {(form === "hold" || form === "release") && (
        <NoteForm
          label={form === "hold" ? "Pause" : "Resume"}
          placeholder={form === "hold" ? "Why pause it? (optional)" : "Note for the next worker (optional)"}
          submit={(note) => api(`${base}/${form}`, { body: { note } })}
          onDone={done}
        />
      )}
      {form === "disagree" && lines.length > 0 && (
        <Disagreement unit={{ projectId: story.projectId, seq: u.seq }} options={lines} initial={lines.at(-1)!.ref} onDone={done} />
      )}
      {shots}
      {!form && offersAutoMerge && <AutoMerge story={story} base={base} reload={reload} />}
      {!form && actions.length > 0 && (
        <div className="unit-now-actions">
          {story.gates.some((g) => g.options.length) && <ReadRequest request={story.pr} />}
          {gates.map((g) => (
            <GateAnswer key={g.id} gate={g} labels={gateLabels.get(g.id)!} reload={reload} />
          ))}
          {actions.includes("retry") && (
            <button className="btn" type="button" onClick={() => setForm("retry")}>
              {u.type === "plan" ? "Plan again" : "Retry"}
            </button>
          )}
          {actions.includes("stop") && (
            <button className="btn" type="button" onClick={() => setForm("stop")}>
              Stop
            </button>
          )}
          {(actions.includes("run-next") || actions.includes("unrun-next")) && <RunNext base={base} marked={actions.includes("unrun-next")} reload={reload} />}
          {actions.includes("hold") && (
            <button className="btn" type="button" onClick={() => setForm("hold")}>
              Pause
            </button>
          )}
          {actions.includes("release") && (
            <button className="btn" type="button" onClick={() => setForm("release")}>
              Resume
            </button>
          )}
          {actions.includes("drop") && (
            <DropButton projectId={story.projectId} seq={u.seq} agent={story.running ? role : null} className="story-disagree" onDone={done} />
          )}
          {actions.includes("disagree") && lines.length > 0 && <DisagreeButton onClick={() => setForm("disagree")} />}
        </div>
      )}
      {!form && entries.length > 0 && (
        <ul className="unit-actions-list" aria-label="Actions">
          {entries.map((e) => (
            <li key={e.key}>
              <b>{e.label}</b> {e.description}
            </li>
          ))}
        </ul>
      )}
      {story.takesNotes && <NoteBox story={story} reload={reload} answering={story.gates.some((g) => g.kind === "lead" && g.options.length === 0)} />}
    </section>
  );
}

function useLiveStep(running: UnitStory["running"]): string | null {
  const lines = useLog(running ? `/api/attempts/${running.attemptId}` : null, !!running);
  const now = useNow(5000);
  if (!running) return null;
  const step = buildTimeline(lines).steps.findLast((s) => s.kind === "tool");
  const took = duration(now - Date.parse(running.startedAt));
  return `A${running.agentNo} · ${took}${step?.kind === "tool" ? ` · ${clip(`${step.name}: ${step.summary}`, 52)}` : ""}`;
}

const TITLE_MAX = 100;

function Title({ projectId, seq, title, onSaved }: { projectId: string; seq: number; title: string; onSaved: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const action = useAction();
  const save = () =>
    action.run(async () => {
      await api(`/api/projects/${projectId}/units/${seq}/title`, { body: { title: text } });
      setText(null);
      onSaved();
    });
  if (text === null)
    return (
      <div className="story-titlebar">
        <h1 className="serif story-title">
          <Inline text={title} />
        </h1>
        <button type="button" className="story-rename mono" onClick={() => setText(title)}>
          rename
        </button>
      </div>
    );
  return (
    <form
      className="story-titlebar"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        className="serif story-title story-title-input"
        aria-label="Unit title"
        value={text}
        maxLength={TITLE_MAX}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setText(null)}
      />
      <button type="submit" className="btn sm lamp" disabled={action.busy || !text.trim() || text.trim() === title}>
        Save
      </button>
      <button type="button" className="btn sm" onClick={() => setText(null)}>
        Cancel
      </button>
      {action.error && <span className="s-bell">{action.error}</span>}
    </form>
  );
}

type Tab = "timeline" | "screens" | "code" | "agents" | "deps";

export function Unit({ projectId, seq }: { projectId: string; seq: number }) {
  const projectName = useProjectName();
  const { data: story, error, reload } = useApi<UnitStory>(`/api/projects/${projectId}/units/${seq}/story`);
  const shots = useShots(projectId, seq);
  const query = useQuery();
  const narrow = useMediaQuery(FACTS);
  const [details, setDetails] = useState(false);
  const [picked, setPicked] = useState<UnitState | null>(null);
  const [order, flip] = useTimeOrder();
  const live = useLiveStep(story?.running ?? null);
  const pinTabs = usePinnedHeight("--tabs-h");
  const raw = query.get("tab");
  const tab: Tab = raw === "screens" || raw === "code" || raw === "agents" || raw === "deps" ? raw : "timeline";
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!story)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading…
      </main>
    );
  const u = story.unit;
  const tone = unitTone(u.state, story.gates.length);
  const own = story.agents.filter((a) => !a.shared);
  const pick = (s: UnitState | null) => setPicked((p) => (s === null || p === s ? null : s));
  const tabs: [Tab, string][] = [
    ["timeline", "Timeline"],
    ...(shots?.shots.length || tab === "screens" ? [["screens", `Screens (${shots?.shots.length ?? 0})`] as [Tab, string]] : []),
    ["code", "Code"],
    ["agents", `Agents (${own.length})`],
    ["deps", story.dependencies.length ? `Dependencies (${story.dependencies.length})` : "Dependencies"],
  ];
  const facts = (
    <dl className="unit-facts">
      <div className="wide">
        <UnitSpec goal={u.goal} acceptance={u.acceptance} context={u.context} />
      </div>
      {story.proof.length > 0 && (
        <div className="wide">
          <dt>Proof</dt>
          <dd className="proof-rows">
            {story.proof.map((row) => {
              const line = proofLine(row);
              return (
                <div key={row.page} className={`proof-row tone-${line.tone}`}>
                  <span className="mono proof-page">
                    {row.isNew && <span className="proof-new">new </span>}
                    {row.page}
                  </span>
                  <span className="proof-result">{line.text}</span>
                  <span className="mono proof-runs">{line.runs}</span>
                </div>
              );
            })}
          </dd>
        </div>
      )}
      <div>
        <dt>Pull request</dt>
        <dd>
          {story.pr ? (
            <a href={story.pr.url} target="_blank" rel="noreferrer">
              #{story.pr.number} on {story.pr.repo}
              {story.pr.draft ? " · draft" : ""}
            </a>
          ) : (
            <span className="muted">none yet</span>
          )}
        </dd>
      </div>
      {u.tag && (
        <div>
          <dt>Tag</dt>
          <dd className="mono">
            {u.tag} · {u.tagPushedAt ? "on the forge" : u.state === "merged" ? "yagura is pushing it" : "yagura tags the merge"}
          </dd>
        </div>
      )}
      {story.origin && (
        <div>
          <dt>From</dt>
          <dd>
            <Link to={`/talk/${story.origin.threadId}`}>{story.origin.title}</Link>
          </dd>
        </div>
      )}
      <div>
        <dt>Branch</dt>
        <dd className="mono">{u.branch ? `${u.branch} → ${story.base ?? "base"}` : <span className="muted">not started</span>}</dd>
      </div>
      <div>
        <dt>Checkout</dt>
        <dd className="mono" style={{ overflowWrap: "anywhere" }}>
          {story.checkout ?? <span className="muted">none yet</span>}
        </dd>
      </div>
      <div>
        <dt>Spent</dt>
        <dd>
          ${story.costUsd.toFixed(2)} · {own.length} agent{own.length === 1 ? "" : "s"}
          {story.started &&
            (story.ended ? ` · ${clock(story.started).slice(0, 5)} to ${clock(story.ended).slice(0, 5)}` : ` · since ${clock(story.started).slice(0, 5)}`)}
        </dd>
      </div>
    </dl>
  );
  return (
    <main className="story">
      <PageHead>
        <div className="story-crumb mono">
          <Link to={`/p/${projectId}`}>{projectName(projectId)}</Link> / U{u.seq}
          {u.repoId ? ` · ${u.repoId}` : ` · ${u.type}`}
          {u.playbook === "guide-upkeep" && <span className="upkeep-tag"> · guide upkeep</span>}
        </div>
        <Title projectId={projectId} seq={u.seq} title={u.title} onSaved={reload} />
        <div className="page-status mono">
          <span className={`s-${tone}`}>{u.state}</span> · {story.now.headline}
        </div>
        <AskWatch key={`${projectId}/${u.seq}`} projectId={projectId} seq={u.seq} originThreadId={story.origin?.threadId ?? null} />
      </PageHead>
      {narrow && (
        <>
          <button type="button" className="btn sm story-details" aria-haspopup="dialog" onClick={() => setDetails(true)}>
            <Info size={16} strokeWidth={1.75} aria-hidden="true" />
            Goal, acceptance and facts
          </button>
          <Slideout open={details} onClose={() => setDetails(false)} label="Details" side="right">
            {facts}
          </Slideout>
        </>
      )}
      <div className="story-split">
        <div className="story-main">
          {u.repoId && u.playbook !== "guide-create" && <GuideNotice repoId={u.repoId} projects={[projectId]} onChange={reload} />}
          <StatusCard
            story={story}
            tone={tone}
            reload={reload}
            shots={tab === "screens" ? null : <ShotStrip data={shots} tab={`/p/${projectId}/u/${u.seq}?tab=screens`} />}
          />
          <div ref={pinTabs} className="hub-tabs sticky" role="tablist" aria-label="Unit details">
            {tabs.map(([k, label]) => (
              <Link
                key={k}
                role="tab"
                aria-selected={tab === k}
                keepScroll
                className={`${tab === k ? "on" : ""}${k === "deps" && !story.dependencies.length ? " none" : ""}`}
                to={`/p/${projectId}/u/${u.seq}${k === "timeline" ? "" : `?tab=${k}`}`}
              >
                {label}
              </Link>
            ))}
            {((tab === "timeline" && story.entries.length > 2) || (tab === "agents" && story.agents.length > 1)) && <OrderToggle order={order} onFlip={flip} />}
          </div>
          {tab === "timeline" && (
            <StateMap moves={story.moves} state={u.state} tone={tone} working={!!story.running} label={live} picked={picked} onPick={pick} />
          )}
          {tab === "timeline" && <Timeline story={story} picked={picked} onPick={pick} reload={reload} order={order} />}
          {tab === "screens" && <ScreensTab data={shots} />}
          {tab === "code" && <CodeTab story={story} />}
          {tab === "agents" && <AgentsTab story={story} order={order} />}
          {tab === "deps" && <DependenciesTab story={story} />}
        </div>
        {!narrow && facts}
      </div>
    </main>
  );
}
