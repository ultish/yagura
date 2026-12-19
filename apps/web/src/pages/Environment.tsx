import { CollapsibleSection } from "../ui/CollapsibleSection";
import { ProjectLinks } from "../ui/ProjectLinks";
import { useState } from "react";
import type { DoctorRun } from "@yagura/core";
import { DoctorReportList } from "./DoctorRun";
import { ANSWER_KEYS, ANSWER_QUESTIONS, type Action, type ActionRun, type Answers } from "@yagura/core/domain";
import { api, useApi, useQuery, type EnvironmentDetail, type RepoView } from "../api";
import { clock } from "../lib/format";
import { Inline } from "../lib/markdown";
import { Link } from "../ui/Link";
import { PageHead } from "../ui/PageHead";
import { RunningDot } from "../ui/Running";
import { useAction } from "../ui/rows";
import { ScopedSettings } from "../ui/settings";
import { EnvironmentValues } from "./environment-values";

type ActionView = Action & { runs: ActionRun[] };
type Tab = "answers" | "actions" | "doctor" | "values" | "settings";
const CONTRACT = new Set(["version", "publish-snapshot", "snapshot-available"]);
const field = { background: "var(--bg)", border: "1px solid var(--btnline)", borderRadius: 4, padding: "8px 10px", font: "inherit" } as const;

const proofOf = (a: ActionView) => {
  const run = a.runs[0];
  if (a.state === "edited") return "not run since your edit";
  if (a.state === "unproven") return "not run yet";
  if (!run) return a.reason ?? "";
  const when = `${run.repoId}@${run.sha.slice(0, 7)} · ${clock(run.createdAt)}`;
  return a.state === "broken" ? `${a.reason ?? "failed"} · ${clock(run.createdAt)}` : `exit 0 · ${when}`;
};

const ANSWER_HINTS: Record<(typeof ANSWER_KEYS)[number], string> = {
  tests: "The command, and any quirk: which tool, which flags, anything that is blocked here.",
  publish: "Which tool, where snapshots go, and that a release is never published.",
  images: "The build tool, the registry, and how images are tagged.",
  run: "How to start the app locally, or how it is deployed.",
  never: "Rules agents must not break in this environment.",
  other: "Anything else a new teammate would need to know.",
};
const ANSWER_PLACEHOLDERS: Record<(typeof ANSWER_KEYS)[number], string> = {
  tests: "e.g. run gradle test, not gradlew",
  publish: "e.g. maven publish to my nexus at localhost:8801; use gradle, not gradlew",
  images: "e.g. docker build, pushed to registry.internal/team",
  run: "e.g. docker compose up; the app is on port 8080",
  never: "e.g. never publish a release version; never delete from Nexus",
  other: "Not answered",
};

function AnswersTab({ id, answers, reload }: { id: string; answers: Answers; reload: () => void }) {
  const [draft, setDraft] = useState<Answers>(answers);
  const save = useAction();
  const changed = ANSWER_KEYS.some((k) => draft[k] !== answers[k]);
  const submit = (doctor: boolean) =>
    save.run(async () => {
      await api(`/api/environments/${id}/answers`, { body: { answers: draft } });
      if (doctor) await api(`/api/environments/${id}/doctor`, { body: { note: "the answers changed" } });
      reload();
    });
  return (
    <div className="env-answers">
      <p className="muted hub-small">In your own words. The doctor turns these into actions, and every agent reads them.</p>
      <div className="env-answer-grid">
        {ANSWER_KEYS.map((k) => (
          <div key={k} className="env-answer">
            <label htmlFor={`answer-${k}`}>{ANSWER_QUESTIONS[k]}</label>
            <span className="env-answer-hint">{ANSWER_HINTS[k]}</span>
            <textarea
              id={`answer-${k}`}
              rows={k === "never" || k === "other" ? 3 : 4}
              value={draft[k]}
              placeholder={ANSWER_PLACEHOLDERS[k]}
              onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
              style={{ ...field, resize: "vertical" }}
            />
          </div>
        ))}
      </div>
      <div className="hub-ask-buttons">
        <button className="btn lamp" type="button" disabled={!changed || save.busy} onClick={() => void submit(false)}>
          Save answers
        </button>
        <button className="btn" type="button" disabled={save.busy} onClick={() => void submit(true)}>
          Save and run the doctor
        </button>
        {save.error && <span className="s-bell">{save.error}</span>}
      </div>
    </div>
  );
}

function ActionForm({ envId, repos, action, onDone }: { envId: string; repos: string[]; action: ActionView | null; onDone: () => void }) {
  const [name, setName] = useState(action?.name ?? "");
  const [repoId, setRepoId] = useState(action?.repoId ?? "");
  const [use, setUse] = useState(action?.use ?? "");
  const [command, setCommand] = useState(action?.command ?? "");
  const [runOn, setRunOn] = useState(action?.repoId ?? repos[0] ?? "");
  const save = useAction();
  const submit = (run: boolean) =>
    save.run(async () => {
      const saved = await api<Action>(`/api/environments/${envId}/actions`, { body: { id: action?.id, repoId: repoId || null, name, use, command } });
      if (run) await api(`/api/actions/${saved.id}/run`, { body: { repoId: repoId || runOn } });
      onDone();
    });
  return (
    <form
      className="env-action-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(false);
      }}
    >
      <div className="env-form-note">
        {action ? `Editing ${action.name}` : "A new action"} · saved when you press Save, proven when it next runs
        {action && action.author !== "you" ? ` · from then on it is yours, and the doctor only suggests` : ""}
      </div>
      <label>
        Name
        <input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="publish-snapshot" style={field} />
      </label>
      <label>
        Applies to
        <select value={repoId} onChange={(e) => setRepoId(e.target.value)} style={field}>
          <option value="">every repo here</option>
          {repos.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label className="wide">
        When to use it
        <input value={use} onChange={(e) => setUse(e.target.value)} placeholder="Publishes this library under $YAGURA_VERSION" style={field} />
      </label>
      <label className="wide">
        Command
        <input
          className="mono"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="gradle publish -Pversion=$YAGURA_VERSION"
          style={field}
        />
      </label>
      <div className="wide hub-ask-buttons">
        <button className="btn lamp" type="submit" disabled={save.busy}>
          Save
        </button>
        <button className="btn" type="button" disabled={save.busy || !(repoId || runOn)} onClick={() => void submit(true)}>
          Save and run on
        </button>
        {!repoId && (
          <select aria-label="Repo to run it on" value={runOn} onChange={(e) => setRunOn(e.target.value)} style={field}>
            {repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        )}
        {repoId && <span className="mono">{repoId}</span>}
        <button className="btn" type="button" onClick={onDone}>
          Cancel
        </button>
        {action && (
          <button
            className="btn story-disagree"
            type="button"
            style={{ marginLeft: "auto" }}
            disabled={save.busy}
            onClick={() =>
              void save.run(async () => {
                await api(`/api/actions/${action.id}/delete`, { body: {} });
                onDone();
              })
            }
          >
            Delete
          </button>
        )}
        {save.error && <span className="s-bell">{save.error}</span>}
      </div>
    </form>
  );
}

function ActionsTab({ envId, actions, repos, reload }: { envId: string; actions: ActionView[]; repos: string[]; reload: () => void }) {
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [started, setStarted] = useState<Record<number, number | null>>({});
  const act = useAction();
  const done = () => {
    setEditing(null);
    reload();
  };
  const run = (a: ActionView, repoId: string | null) =>
    act.run(async () => {
      await api(`/api/actions/${a.id}/run`, { body: { repoId } });
      setStarted((s) => ({ ...s, [a.id]: a.lastRunId }));
    });
  return (
    <>
      <div className="env-tab-bar">
        <span className="muted hub-small">Click an action to edit it. yagura itself runs the three marked yagura, after a library unit merges.</span>
        <button className="btn sm" type="button" onClick={() => setEditing("new")}>
          Add an action
        </button>
      </div>
      {editing === "new" && <ActionForm envId={envId} repos={repos} action={null} onDone={done} />}
      {act.error && <div className="s-bell">{act.error}</div>}
      {!actions.length && editing !== "new" && <p className="muted">No actions yet. Answer how this environment works, then run the doctor.</p>}
      {actions.length > 0 && (
        <div className="hub-table-wrap">
          <table className="hub-table hub-cards env-actions">
            <thead>
              <tr>
                <th>Action</th>
                <th>When to use it</th>
                <th>Applies to</th>
                <th>State</th>
                <th>
                  <span className="sr-only">Run</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {actions.map((a) => {
                const running = a.id in started && started[a.id] === a.lastRunId;
                return editing === a.id ? (
                  <tr key={a.id}>
                    <td colSpan={5}>
                      <ActionForm envId={envId} repos={repos} action={a} onDone={done} />
                    </td>
                  </tr>
                ) : (
                  <tr key={a.id} className={a.state === "broken" ? "env-broken" : undefined}>
                    <td className="mono">
                      <button type="button" className="env-name" onClick={() => setEditing(a.id)}>
                        {a.name}
                      </button>
                      {CONTRACT.has(a.name) && <div className="env-yagura">yagura</div>}
                    </td>
                    <td data-label="When to use it">
                      <Inline text={a.use} />
                      <div className="mono env-command">{a.command}</div>
                      {a.suggestion && (
                        <div className="env-suggestion">
                          <b>The doctor suggests</b> <Inline text={a.suggestion.why} />
                          <div className="mono">{a.suggestion.command}</div>
                          <div className="hub-ask-buttons">
                            <button
                              className="btn sm lamp"
                              type="button"
                              onClick={() => void act.run(() => api(`/api/actions/${a.id}/suggestion`, { body: { accept: true } }).then(reload))}
                            >
                              Accept
                            </button>
                            <button
                              className="btn sm"
                              type="button"
                              onClick={() => void act.run(() => api(`/api/actions/${a.id}/suggestion`, { body: { accept: false } }).then(reload))}
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                    <td data-label="Applies to" className="mono">
                      {a.repoId ?? "every repo"}
                    </td>
                    <td data-label="State">
                      <span className={`chip story-${a.state === "proven" ? "pine" : a.state === "broken" ? "bell" : "amber"}`}>
                        {running && <RunningDot />}
                        {running ? "running" : a.state}
                      </span>
                      <div className="muted hub-small">{proofOf(a)}</div>
                      <div className="muted hub-small">{a.author === "you" ? "yours" : a.author === "doctor" ? "by the doctor" : "added by an agent"}</div>
                    </td>
                    <td>
                      <button className="btn sm" type="button" disabled={running || act.busy} onClick={() => void run(a, a.repoId ?? repos[0] ?? null)}>
                        Run now
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function DoctorTab({ id, runs }: { id: string; runs: DoctorRun[] }) {
  if (!runs.length)
    return <p className="muted">No doctor has run here yet. One runs on each repo when a project is set up on this environment, or when you ask.</p>;
  const running = runs.filter((r) => r.state === "running");
  const finished = runs.filter((r) => r.state !== "running");
  const row = (r: DoctorRun) => (
    <section key={r.id}>
      <h3>
        <Link to={`/d/${r.id}`} className="mono">
          D{r.id}
        </Link>
        <span className="mono">{r.repoId}</span>
        <span className="muted hub-small">
          {r.state === "running" && <RunningDot />}
          {r.state === "running" ? "looking now" : r.state} · {clock(r.startedAt)} · woken because {TRIGGER[r.trigger]} · ${r.costUsd.toFixed(2)}
        </span>
      </h3>
      {r.state !== "running" && !r.report && <p className="s-bell">This run ended without a report.</p>}
      {r.report && <DoctorReportList report={r.report} />}
    </section>
  );
  const key = `environment.${id}.doctor.finished`;
  return (
    <div>
      <div className="env-doctor">{running.map(row)}</div>
      <CollapsibleSection key={key} storageKey={key} title="Finished" count={finished.length}>
        <div className="env-doctor">{finished.map(row)}</div>
      </CollapsibleSection>
    </div>
  );
}

const TRIGGER: Record<DoctorRun["trigger"], string> = { setup: "a project was set up", asked: "you asked", broken: "an action broke" };

function StatusCard({ id, actions, runs, reload }: { id: string; actions: ActionView[]; runs: DoctorRun[]; reload: () => void }) {
  const ask = useAction();
  const [noRepos, setNoRepos] = useState(false);
  const broken = actions.filter((a) => a.state === "broken");
  const running = runs.filter((r) => r.state === "running");
  const latest = runs.filter((r, i) => runs.findIndex((x) => x.repoId === r.repoId) === i);
  const failing = latest.flatMap((r) => (r.report?.fails ?? []).map((f) => `${r.repoId}: ${f}`));
  const untried = actions.filter((a) => a.state === "unproven" || a.state === "edited");
  const tone = broken.length || failing.length ? "bell" : running.length || untried.length ? "lamp" : actions.length ? "pine" : "muted";
  const headline = running.length
    ? `The doctor is looking at ${running.map((r) => r.repoId).join(", ")}.`
    : broken.length
      ? `${broken.length} action${broken.length === 1 ? " is" : "s are"} broken.`
      : !actions.length
        ? "No actions yet."
        : failing.length
          ? "The doctor could not make everything work."
          : untried.length
            ? `${untried.length} of ${actions.length} actions not run since they were written or edited.`
            : `${actions.length} action${actions.length === 1 ? "" : "s"}, all working.`;
  const detail = [
    ...broken.map((a) => `${a.name}${a.repoId ? ` on ${a.repoId}` : ""}: ${a.reason ?? "no reason recorded"}`),
    ...failing.filter((f) => !broken.some((a) => f.includes(a.name))),
    ...untried.map((a) => `${a.name}: run it to prove it.`),
    ...(!actions.length ? ["Answer how this environment works, then run the doctor."] : []),
  ];
  return (
    <section className={`unit-now tone-${tone}`} aria-label="Now">
      <div className="env-now">
        <div style={{ minWidth: 0, flex: "1 1 420px" }}>
          <h2>{headline}</h2>
          {detail.map((d) => (
            <p key={d}>
              <Inline text={d} />
            </p>
          ))}
        </div>
        <button
          className="btn lamp"
          type="button"
          disabled={ask.busy || running.length > 0}
          onClick={() =>
            void ask.run(async () => {
              const r = await api<{ asked: boolean; repos: string[] }>(`/api/environments/${id}/doctor`, { body: { note: "" } });
              setNoRepos(r.repos.length === 0);
              reload();
            })
          }
        >
          Run the doctor
        </button>
      </div>
      {ask.error && <div className="s-bell">{ask.error}</div>}
      {noRepos && !running.length && (
        <p className="muted">
          A doctor looks at the repos of the projects that use this environment, and no project does yet. <Link to="/projects/new">Create a project</Link> and
          pick this environment ({id}), then come back and run the doctor.
        </p>
      )}
    </section>
  );
}

export function Environment({ id }: { id: string }) {
  const detail = useApi<EnvironmentDetail>(`/api/environments/${id}`);
  const actions = useApi<ActionView[]>(`/api/environments/${id}/actions`);
  const doctor = useApi<DoctorRun[]>(`/api/environments/${id}/doctor`);
  const repos = useApi<RepoView[]>("/api/repos");
  const query = useQuery();
  const raw = query.get("tab");
  const tab: Tab = raw === "answers" || raw === "doctor" || raw === "values" || raw === "settings" ? raw : "actions";
  const reload = () => {
    detail.reload();
    actions.reload();
    doctor.reload();
  };
  if (detail.error) return <main className="story s-bell">{detail.error}</main>;
  if (!detail.data || !actions.data || !doctor.data) return <main className="story muted">Loading…</main>;
  const env = detail.data.environment;
  const answered = ANSWER_KEYS.filter((k) => env.answers[k]).length;
  const repoIds = (repos.data ?? []).map((r) => r.repo.id);
  const tabs: [Tab, string][] = [
    ["answers", `How it works (${answered} of ${ANSWER_KEYS.length} answered)`],
    ["actions", `Actions (${actions.data.length})`],
    ["doctor", `Doctor runs (${doctor.data.length})`],
    ["values", `Values (${detail.data.values.length})`],
    ["settings", "Settings"],
  ];
  return (
    <main className="story">
      <PageHead>
        <div className="story-crumb mono">
          <Link to="/environments">Environments</Link> / {env.id}
        </div>
        <h1 className="serif story-title">{env.name}</h1>
      </PageHead>
      <dl className="unit-facts env-facts">
        <div>
          <dt>Runs on</dt>
          <dd className="mono">
            {env.provider} · {env.capacity} slot{env.capacity === 1 ? "" : "s"}
          </dd>
        </div>
        <div className="wide">
          <dt>Projects</dt>
          <dd>
            <ProjectLinks projects={detail.data.projects} storageKey={`environment.${id}.projects.closed`} empty="none" />
          </dd>
        </div>
      </dl>
      <StatusCard id={id} actions={actions.data} runs={doctor.data} reload={reload} />
      <div className="hub-tabs" role="tablist" aria-label="Environment">
        {tabs.map(([k, label]) => (
          <Link key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} to={`/e/${id}${k === "actions" ? "" : `?tab=${k}`}`}>
            {label}
          </Link>
        ))}
      </div>
      <div className="env-tab">
        {tab === "answers" && <AnswersTab key={JSON.stringify(env.answers)} id={id} answers={env.answers} reload={reload} />}
        {tab === "actions" && <ActionsTab envId={id} actions={actions.data} repos={repoIds} reload={reload} />}
        {tab === "doctor" && <DoctorTab id={id} runs={doctor.data} />}
        {tab === "values" && <EnvironmentValues id={id} onChanged={reload} />}
        {tab === "settings" && <ScopedSettings scope="environment" id={id} />}
      </div>
    </main>
  );
}
