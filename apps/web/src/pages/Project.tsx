import { CollapsibleSection } from "../ui/CollapsibleSection";
import { ProjectTitle } from "../ui/ProjectTitle";
import { useProjectName } from "../lib/project-names";
import { answerLabels, answerMeans, numberedAnswers } from "../lib/gates";
import { Fragment, useEffect, useState } from "react";
import { api, useApi, useNow, type ProjectDetail, type UnitView } from "../api";
import { modelName, sha, spend, tokens } from "../lib/format";
import { type Group, byRunOrder, groupOf, isBuild, jobName, latestAttempt, openGateFor, roleOf, statusLine, unitActions } from "../lib/units";
import { Inline } from "../lib/markdown";
import { Beacons } from "../scene/Beacons";
import { AskWatch } from "../ui/AskWatch";
import { DropButton } from "../ui/DropButton";
import { Link } from "../ui/Link";
import { ReadRequest } from "../ui/ReadRequest";
import { PageHead } from "../ui/PageHead";
import { DismissGate, NoteForm, Row, useAction } from "../ui/rows";
import { CloseProject } from "../ui/CloseProject";
import { ProjectOptions } from "../ui/ProjectOptions";
import { ScopedSettings } from "../ui/settings";

const GROUPS: { key: Group; title: string; bell?: boolean; collapsed?: boolean }[] = [
  { key: "bell", title: "The bell · needs you", bell: true },
  { key: "lit", title: "Lanterns lit" },
  { key: "waiting", title: "Waiting, in run order" },
  { key: "merged", title: "Merged", collapsed: true },
  { key: "dropped", title: "Dropped", collapsed: true },
];

type Gate = ProjectDetail["gates"][number];

function gateAnswers(gate: Gate) {
  const labels = answerLabels([gate]).get(gate.id)!;
  return { labels, numbered: numberedAnswers(gate.options, labels) };
}

function AnswerList({ numbered }: { numbered: ReturnType<typeof numberedAnswers> }) {
  if (!numbered.length) return null;
  return (
    <ul className="unit-actions-list" aria-label="Answers">
      {numbered.map((a) => (
        <li key={a.option}>
          <b>{a.label}</b> {answerMeans(a.option)}
        </li>
      ))}
    </ul>
  );
}

// What the developer just asked for, shown before the daemon confirms it. It stands only while the daemon still reports the `from` it was asked on.
interface HoldAsked {
  from: string | null;
  to: string | null;
  reason: string | null;
}

function useHolds(projectId: string, detail: ProjectDetail | null, reload: () => void) {
  const [asked, setAsked] = useState<ReadonlyMap<number, HoldAsked>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const without = <V,>(m: ReadonlyMap<number, V>, id: number) => new Map([...m].filter(([k]) => k !== id));
  useEffect(() => {
    if (!detail) return;
    const heldAt = new Map<number, string | null>(detail.units.map((u) => [u.id, u.heldAt]));
    setAsked((m) => ([...m].every(([id, a]) => heldAt.get(id) === a.from) ? m : new Map([...m].filter(([id, a]) => heldAt.get(id) === a.from))));
  }, [detail]);
  const units = detail?.units.map((u) => {
    const a = asked.get(u.id);
    return a && a.from === u.heldAt ? { ...u, heldAt: a.to as UnitView["heldAt"], holdReason: a.reason } : u;
  });
  const toggle = (u: UnitView, note: string) => {
    const from = detail!.units.find((x) => x.id === u.id)!.heldAt;
    const pause = !u.heldAt;
    setErrors((m) => without(m, u.id));
    setAsked((m) => new Map(m).set(u.id, { from, to: pause ? new Date().toISOString() : null, reason: pause ? note.trim() || null : null }));
    api(`/api/projects/${projectId}/units/${u.seq}/${pause ? "hold" : "release"}`, { body: { note } }).then(reload, (e: unknown) => {
      setAsked((m) => without(m, u.id));
      setErrors((m) => new Map(m).set(u.id, e instanceof Error ? e.message : String(e)));
    });
  };
  return { d: detail && units ? { ...detail, units } : null, errors, toggle };
}

function UnitRow({
  d,
  u,
  now,
  reload,
  holdError,
  onHold,
}: {
  d: ProjectDetail;
  u: UnitView;
  now: number;
  reload: () => void;
  holdError?: string;
  onHold: (note: string) => void;
}) {
  const action = useAction();
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(reload));
  const [retrying, setRetrying] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [waking, setWaking] = useState(false);
  const [holding, setHolding] = useState(false);
  const status = statusLine(d, u, now);
  const gate = openGateFor(d, u);
  const answers = gate && gateAnswers(gate);
  const last = latestAttempt(u);
  const running = u.attempts.find((a) => a.state === "running");
  const can = unitActions(u, gate ? 1 : 0, !!running);
  const base = `/api/projects/${d.project.id}/units/${u.seq}`;
  const facts = last && (
    <>
      <span>
        <b>{modelName(last.model)}</b> · try {u.attempts.length} of {u.maxAttempts}
        {last.skills.length ? (last.missingSkills.length ? ` · skills ✕ ${last.missingSkills.join(", ")}` : " · skills ✓") : ""}
      </span>
      {last.contextPeak > 0 && <span>ctx {tokens(last.contextPeak)}</span>}
      {last.branch && <span>{last.branch}</span>}
      {u.mergedSha && <span>merged {sha(u.mergedSha, 10)}</span>}
    </>
  );
  return (
    <Row
      seq={<Link to={`/p/${d.project.id}/u/${u.seq}`}>U{u.seq}</Link>}
      goal={<Inline text={u.title} />}
      to={`/p/${d.project.id}/u/${u.seq}`}
      tag={
        d.repos.length > 1 && u.repoId ? (
          <Link className="repo-tag" to={`/r/${u.repoId}`}>
            {u.repoId}
          </Link>
        ) : null
      }
      status={<Inline text={status.text} />}
      tone={status.tone}
      facts={facts}
      extra={
        <>
          {answers && <AnswerList numbered={answers.numbered} />}
          {retrying && (
            <NoteForm
              label="Retry"
              placeholder="What should the next try do differently? (optional)"
              submit={(note) => api(`${base}/retry`, { body: { note } })}
              onDone={() => (setRetrying(false), reload())}
            />
          )}
          {waking && (
            <NoteForm
              label="Ask the unit lead"
              placeholder="What should the unit lead look at? (optional)"
              submit={(note) => api(`${base}/wake`, { body: { note } })}
              onDone={() => (setWaking(false), reload())}
            />
          )}
          {holding && (
            <NoteForm
              label={u.heldAt ? "Resume" : "Pause"}
              placeholder={u.heldAt ? "Note for the next worker (optional)" : "Why pause it? (optional)"}
              submit={async (note) => onHold(note)}
              onDone={() => setHolding(false)}
            />
          )}
          {stopping && running && (
            <NoteForm
              label="Stop"
              placeholder="Note for the next attempt (optional)"
              submit={(note) => api(`/api/attempts/${running.id}/stop`, { body: { note: note || null } })}
              onDone={() => (setStopping(false), reload())}
            />
          )}
          {(action.error ?? holdError) && (
            <span className="s-bell" style={{ fontSize: 13 }}>
              {action.error ?? holdError}
            </span>
          )}
        </>
      }
      stacked={!!answers?.numbered.length}
      actions={
        !retrying &&
        !waking &&
        !holding &&
        !stopping && (
          <>
            {gate &&
              gate.options.map((o, i) => (
                <button
                  key={o}
                  className={`btn${i === 0 ? " bell" : ""}`}
                  type="button"
                  disabled={action.busy}
                  onClick={() => run(() => api(`/api/gates/${gate.id}/answer`, { body: { answer: o } }))}
                >
                  {answers!.labels[i]}
                </button>
              ))}
            {gate && <ReadRequest request={u.request} />}
            {gate && <DismissGate id={gate.id} onDone={reload} />}
            {can.includes("retry") && (
              <button className="btn" type="button" onClick={() => setRetrying(true)}>
                Retry with a note
              </button>
            )}
            {can.includes("ask-lead") && (
              <button className="btn" type="button" onClick={() => setWaking(true)}>
                Ask the unit lead
              </button>
            )}
            {running && (
              <Link className="btn as-button" to={`/a/${running.id}`}>
                Watch
              </Link>
            )}
            {can.includes("stop") && (
              <button className="btn" type="button" onClick={() => setStopping(true)}>
                Stop
              </button>
            )}
            {(can.includes("run-next") || can.includes("unrun-next")) && (
              <button
                className="btn"
                type="button"
                disabled={action.busy}
                onClick={() => run(() => api(`${base}/run-next`, { body: { enabled: can.includes("run-next") } }))}
              >
                {can.includes("unrun-next") ? "Run in order" : "Run next"}
              </button>
            )}
            {(can.includes("hold") || can.includes("release")) && (
              <button className="btn" type="button" onClick={() => setHolding(true)}>
                {can.includes("release") ? "Resume" : "Pause"}
              </button>
            )}
            {can.includes("drop") && (
              <DropButton
                projectId={d.project.id}
                seq={u.seq}
                agent={running ? roleOf(u.type, running.harness, running.n, running.role).toLowerCase() : null}
                onDone={reload}
              />
            )}
          </>
        )
      }
    />
  );
}

function ProjectGates({ d }: { d: ProjectDetail }) {
  const action = useAction();
  const gates = d.gates.filter((g) => g.state === "open" && !g.unitId);
  return (
    <>
      {gates.map((g) => {
        const { labels, numbered } = gateAnswers(g);
        return (
          <Row
            key={g.id}
            seq="project"
            goal={<Inline text={g.question} />}
            status={g.defaultOption ? `Default if nobody answers: ${g.defaultOption}.` : undefined}
            tone={g.kind === "report" ? "pine" : "bell"}
            extra={<AnswerList numbered={numbered} />}
            stacked={!!numbered.length}
            actions={
              <>
                {g.options.map((o, i) => (
                  <button
                    key={o}
                    className={`btn${i === 0 && g.kind !== "report" ? " bell" : ""}`}
                    type="button"
                    disabled={action.busy}
                    onClick={() => action.run(() => api(`/api/gates/${g.id}/answer`, { body: { answer: o } }))}
                  >
                    {labels[i]}
                  </button>
                ))}
                <DismissGate id={g.id} />
              </>
            }
          />
        );
      })}
    </>
  );
}

const RECENT_THREADS = 6;

function Conversations({ projectId, threads, closedThreadIds }: { projectId: string; threads: number[]; closedThreadIds?: number[] }) {
  const [all, setAll] = useState(false);
  const closedIds = new Set(closedThreadIds);
  const newest = threads.toReversed();
  const closed = newest.filter((t) => closedIds.has(t));
  const open = newest.filter((t) => !closedIds.has(t));
  const shown = all ? open : open.slice(0, RECENT_THREADS);
  const link = (t: number) => (
    <Link key={t} to={`/talk/${t}`}>
      thread {t}
    </Link>
  );
  return (
    <nav aria-label="Conversations" className="mono" style={{ fontSize: 12, display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 14px" }}>
      <span className="muted">conversations</span>
      {shown.map(link)}
      {open.length > RECENT_THREADS && (
        <button
          type="button"
          className="mono"
          aria-expanded={all}
          onClick={() => setAll((v) => !v)}
          style={{ fontSize: 12, background: "none", border: 0, padding: 0, color: "var(--amber)", cursor: "pointer" }}
        >
          {all ? `show latest ${RECENT_THREADS}` : `show all ${open.length}`}
        </button>
      )}
      <CollapsibleSection storageKey={`project.${projectId}.conversations.closed`} title="Closed" count={closed.length}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px" }}>{closed.map(link)}</div>
      </CollapsibleSection>
    </nav>
  );
}

export function Project({ id }: { id: string }) {
  const projectName = useProjectName();
  const now = useNow(1000);
  const { data, error, reload } = useApi<ProjectDetail>(`/api/projects/${id}`);
  const { d, errors: holdErrors, toggle } = useHolds(id, data, reload);
  const action = useAction();
  const [andon, setAndon] = useState(false);
  const [open, setOpen] = useState({ options: false, settings: false });
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!d)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading {id}…
      </main>
    );
  const p = d.project;
  const work = d.units.filter(isBuild);
  const byGroup = (g: Group) => {
    const units = work.filter((u) => groupOf(d, u) === g);
    return g === "waiting" ? units.sort(byRunOrder(d)) : units;
  };
  const facts = [
    p.environmentId ? (
      <span key="env">
        runs in <Link to={`/e/${p.environmentId}`}>{p.environmentId}</Link>
      </span>
    ) : (
      "no environment"
    ),
    p.mergePolicy === "auto" ? "merges automatically" : "merge by hand",
    `${d.maxInFlight} agent slots`,
    spend(d.costUsd, d.budgetUsd),
    ...p.refs,
    p.after.length ? `after ${p.after.map(projectName).join(", ")}` : "",
    p.state !== "active" ? p.state : "",
  ].filter(Boolean);
  return (
    <main>
      <PageHead className="wide">
        <div className="mono muted" style={{ fontSize: 12.5, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" }}>
          {d.repos.map((r) => {
            const units = work.filter((u) => u.repoId === r.id);
            const landed = units.filter((u) => u.state === "merged").length;
            return (
              <Link key={r.id} className="repo-chip" to={`/r/${r.id}`} title={`${r.id}: open the repo browser`}>
                {r.id}@{r.target ?? r.defaultBranch}
                <span className="muted">{units.length ? `${landed}/${units.length} landed` : "no units"}</span>
              </Link>
            );
          })}
          <span>
            {facts.map((f, i) => (
              <Fragment key={i}>
                {i > 0 && " · "}
                {f}
              </Fragment>
            ))}
          </span>
          <a href="#project-options" onClick={() => setOpen((o) => ({ ...o, options: true }))}>
            change
          </a>
        </div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 20, flexWrap: "wrap" }}>
          <ProjectTitle key={p.id} project={p} onSaved={reload} />
          <div style={{ marginLeft: "auto", display: "flex", gap: 10 }}>
            {p.andonReason ? (
              <button
                className="btn"
                type="button"
                disabled={action.busy}
                title="Let this project start new agents again."
                onClick={() => action.run(() => api(`/api/projects/${p.id}/andon`, { body: { reason: null } }))}
              >
                Clear andon
              </button>
            ) : (
              <button
                className="btn"
                type="button"
                title="Stop this project from starting any new agents. Agents already running finish; nothing new starts until you clear it."
                onClick={() => setAndon(true)}
              >
                Ring andon
              </button>
            )}
            <CloseProject d={d} onDone={reload} />
            <Link
              className="btn lamp"
              to={d.threads.length ? `/talk/${d.threads.at(-1)}?say=${encodeURIComponent(`@${p.id} `)}` : `/talk?say=${encodeURIComponent(`@${p.id} `)}`}
            >
              Add work
            </Link>
          </div>
        </div>
        <AskWatch key={p.id} projectId={p.id} originThreadId={d.originThreadId} />
      </PageHead>
      <section style={{ padding: "2px 36px 8px", display: "flex", flexDirection: "column", gap: 10 }}>
        {andon && (
          <NoteForm
            label="Ring andon"
            placeholder="Why stop new work on this project?"
            submit={(reason) => api(`/api/projects/${p.id}/andon`, { body: { reason: reason || "stopped by operator" } })}
            onDone={() => setAndon(false)}
          />
        )}
        {p.andonReason && <div className="s-bell">Andon: {p.andonReason}. No new agents start until it is cleared.</div>}
        <p style={{ margin: 0, fontSize: 16.5, lineHeight: 1.6, color: "var(--soft)", maxWidth: 820 }}>
          <Inline text={p.goal} />{" "}
          <span className="muted">
            Done when: <Inline text={p.predicate} />
          </span>
        </p>
        {d.summary && (
          <p className="muted" style={{ margin: 0, fontSize: 14, maxWidth: 820 }}>
            Planner: <Inline text={d.summary} />
          </p>
        )}
        <nav aria-label="Project pages" className="mono" style={{ fontSize: 12, display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 16px" }}>
          <span className="muted">project pages</span>
          <Link to={`/p/${d.project.id}/spec`}>spec →</Link>
          <Link to={`/p/${d.project.id}/graph`}>all units as a graph →</Link>
          <Link to={`/p/${d.project.id}/prompts`}>prompts: what its agents are told →</Link>
        </nav>
        {d.threads.length > 0 && <Conversations key={id} projectId={id} threads={d.threads} closedThreadIds={d.closedThreadIds} />}
      </section>
      <Beacons d={d} now={now} />
      <section
        style={{ padding: "20px 36px 48px", display: "flex", flexDirection: "column", gap: 24, background: "var(--bg2)", borderTop: "1px solid var(--line)" }}
      >
        {!work.length && (
          <div className="empty">
            {d.planning
              ? "The project lead is thinking about the first units."
              : p.state === "framing"
                ? `Dark until ${p.after.map(projectName).join(", ")} closes.`
                : "No units yet."}
          </div>
        )}
        {GROUPS.map((g) => {
          const units = byGroup(g.key);
          const extras = g.key === "bell" ? d.gates.filter((x) => x.state === "open" && !x.unitId).length : 0;
          if (!units.length && !extras) return null;
          const rows = units.map((u) => (
            <UnitRow key={u.id} d={d} u={u} now={now} reload={reload} holdError={holdErrors.get(u.id)} onHold={(note) => toggle(u, note)} />
          ));
          if (g.collapsed) {
            const key = `project.${id}.units.${g.key}`;
            return (
              <CollapsibleSection key={key} storageKey={key} title={g.title} count={units.length}>
                {rows}
              </CollapsibleSection>
            );
          }
          return (
            <div key={g.key}>
              <div className="gh">
                <h2 className="h2" style={g.bell ? { color: "var(--bell-text)" } : undefined}>
                  {g.title}
                </h2>
                <span className="n">{units.length + extras}</span>
              </div>
              {g.key === "bell" && <ProjectGates d={d} />}
              {rows}
            </div>
          );
        })}
        {d.skills.length > 0 && (
          <div>
            <h2 className="h2">Project skills</h2>
            <div className="facts" style={{ marginTop: 6 }}>
              {d.skills.map((k) => (
                <span key={k.skill} className={k.installed ? undefined : "s-bell"}>
                  <span className="mono">{k.skill}</span> {k.purposes.join(", ")}
                  {k.installed ? "" : " · not installed where agents run"}
                </span>
              ))}
            </div>
          </div>
        )}
        <div id="project-options">
          <div className="gh">
            <h2 className="h2">Options</h2>
            <button
              type="button"
              className="mono"
              onClick={() => setOpen((o) => ({ ...o, options: !o.options }))}
              style={{ fontSize: 12, background: "none", border: 0, color: "var(--amber)", cursor: "pointer" }}
              aria-expanded={!!open.options}
            >
              {open.options ? "hide" : "show"}
            </button>
          </div>
          {open.options && (
            <ProjectOptions
              key={`${p.mergePolicy}${p.environmentId}${p.standing}${p.refs.join()}${d.repos.map((r) => r.target).join()}`}
              p={p}
              repos={d.repos}
              onSaved={reload}
            />
          )}
        </div>
        <div>
          <div className="gh">
            <h2 className="h2">Settings</h2>
            <button
              type="button"
              className="mono"
              onClick={() => setOpen((o) => ({ ...o, settings: !o.settings }))}
              style={{ fontSize: 12, background: "none", border: 0, color: "var(--amber)", cursor: "pointer" }}
              aria-expanded={!!open.settings}
            >
              {open.settings ? "hide" : "show"}
            </button>
          </div>
          {open.settings && <ScopedSettings scope="project" id={p.id} />}
        </div>
      </section>
    </main>
  );
}
