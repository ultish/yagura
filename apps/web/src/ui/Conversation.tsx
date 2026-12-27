import { useProjectName } from "../lib/project-names";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import { api, useApi, type Proposal, type ProjectSummary, type ThreadMessage, type ThreadView } from "../api";
import { atEnd } from "../lib/follow";
import { clock } from "../lib/format";
import { Inline, Markdown } from "../lib/markdown";
import { hasStarted, replacedBy, startedBy } from "../lib/proposal-result";
import { useMediaQuery } from "../lib/media";
import { checkImages, imageFilesOf, toBase64 } from "../lib/pasted-image";
import { Link } from "./Link";
import { UnitSpec, type SpecAcceptance } from "./UnitSpec";
import { MentionInput } from "./MentionInput";
import { LiveTurnCalls, TurnCallsFor } from "./TurnCalls";
import { useAction } from "./rows";

const ROLE = {
  human: { label: "you", color: "var(--info)" },
  watchman: { label: "watchman", color: "var(--amber)" },
  system: { label: "yagura", color: "var(--pine)" },
} as const;

interface ProposedUnit {
  key: string;
  title?: string;
  goal: string;
  acceptance?: SpecAcceptance[];
  context?: string[];
}

export function ProposedUnits({ units, prefix }: { units: ProposedUnit[]; prefix?: string }) {
  return (
    <div className="proposed-units">
      {units.map((u) => (
        <details key={u.key} className="proposed-unit">
          <summary>
            {prefix && `${prefix} + `}
            <Inline text={u.title ?? u.goal} />
          </summary>
          <UnitSpec goal={u.goal} acceptance={u.acceptance ?? []} context={u.context ?? []} />
        </details>
      ))}
    </div>
  );
}

interface ProposalBody {
  summary: string;
  repos?: { id: string; description?: string; existing?: string; forge?: string; land?: string }[];
  environments?: (
    | { id: string; template: string; answers?: Record<string, string> }
    | { id: string; provider?: string; capacity?: number; presets?: string[]; values?: { name: string; value: string }[] }
  )[];
  projects?: {
    id: string;
    goal: string;
    predicate?: string;
    standing?: boolean;
    merge?: string;
    minTier?: string;
    after?: string[];
    environment?: string | null;
    units?: ProposedUnit[];
  }[];
  amend?: { project: string; units: ProposedUnit[] }[];
  spec?: { project: string; section: string; body: string | null }[];
}

function Outcome({ result }: { result: unknown }) {
  const projectName = useProjectName();
  const s = startedBy(result);
  if (!hasStarted(s)) return null;
  return (
    <div className="facts" style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--line2)" }}>
      <span>Started:</span>
      {s.projects.map((id) => (
        <Link key={`p${id}`} to={`/p/${id}`}>
          project {projectName(id)}
        </Link>
      ))}
      {s.units.map((u) => (
        <Link key={`u${u.project}${u.seq}`} to={`/p/${u.project}/u/${u.seq}`}>
          {projectName(u.project)} U{u.seq}
        </Link>
      ))}
      {s.environments.map((id) => (
        <Link key={`e${id}`} to={`/e/${id}`}>
          environment {id}
        </Link>
      ))}
      {s.repos.map((id) => (
        <Link key={`r${id}`} to={`/repos#${id}`}>
          repo {id}
        </Link>
      ))}
    </div>
  );
}

export function ProposalCard({ p, onEdit }: { p: Proposal & { routes?: Record<string, { text: string; ok: boolean }> }; onEdit: (text: string) => void }) {
  const projectName = useProjectName();
  const action = useAction();
  const body = p.body as ProposalBody;
  const pending = p.state === "pending";
  const successor = p.state === "discarded" ? replacedBy(p.result) : null;
  const tone = pending ? "var(--bad-border)" : p.state === "applied" ? "var(--ok-border)" : "var(--btnline)";
  return (
    <div style={{ marginTop: 12, border: `1px solid ${tone}`, borderRadius: 6, padding: "14px 16px", background: "var(--bg)" }}>
      <div className="mono" style={{ fontSize: 12, color: pending ? "var(--bell-text)" : p.state === "applied" ? "var(--pine)" : "var(--muted)" }}>
        PROPOSAL {p.id} · {pending ? "WAITING FOR YOU" : p.state.toUpperCase()}
      </div>
      <div style={{ fontSize: 15, marginTop: 6 }}>
        <Inline text={body.summary} />
      </div>
      <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 14, display: "flex", flexDirection: "column", gap: 4 }}>
        {body.repos?.map((r) => (
          <li key={`r${r.id}`}>
            {r.existing ? "existing" : "new"} repo <span className="mono">{r.id}</span>
            {r.existing ? `: ${r.existing}` : r.description ? `: ${r.description}` : ""}
            {r.forge ? ` · forge ${r.forge}` : r.land === "push" ? " · pushes to its target or default branch" : ""}
          </li>
        ))}
        {body.environments?.map((e) => (
          <li key={`e${e.id}`}>
            environment <span className="mono">{e.id}</span>
            {"template" in e ? (
              <>
                {" "}
                from template <span className="mono">{e.template}</span>
                {e.answers && Object.keys(e.answers).length ? (
                  <div className="facts" style={{ marginTop: 2 }}>
                    {Object.entries(e.answers).map(([k, v]) => (
                      <span key={k} className="mono">
                        {k}={v}
                      </span>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <>
                {" "}
                ({e.provider ?? "local-process"}, {e.capacity ?? 1} {(e.capacity ?? 1) === 1 ? "slot" : "slots"})
                <div className="facts" style={{ marginTop: 2 }}>
                  {e.values?.map((v) => (
                    <span key={v.name} className="mono">
                      {v.name}={v.value}
                    </span>
                  ))}
                  {e.presets?.map((p) => (
                    <span key={p}>preset {p}</span>
                  ))}
                </div>
              </>
            )}
          </li>
        ))}
        {body.projects?.map((pr) => (
          <li key={`p${pr.id}`}>
            project <b>{projectName(pr.id)}</b>: <Inline text={pr.goal} />
            <div className="facts" style={{ marginTop: 2 }}>
              {pr.predicate ? (
                <span>
                  done when: <Inline text={pr.predicate} />
                </span>
              ) : null}
              {(pr.standing ?? !pr.predicate) && <span>stays open until you close it</span>}
              <span>merge {pr.merge ?? "human"}</span>
              {p.routes?.[pr.id] && <span className={p.routes[pr.id]!.ok ? undefined : "s-bell"}>{p.routes[pr.id]!.text}</span>}
              <span>≥ {pr.minTier ?? "unit-verified"}</span>
              {pr.after?.length ? <span>after {pr.after.map(projectName).join(", ")}</span> : null}
              {pr.units?.length ? <span>{pr.units.length} starting units</span> : null}
            </div>
            {pr.units?.length ? <ProposedUnits units={pr.units} /> : null}
          </li>
        ))}
        {body.amend?.map((a) => (
          <li key={`a${a.project}`}>
            <ProposedUnits units={a.units} prefix={projectName(a.project)} />
          </li>
        ))}
        {body.spec?.map((e) => (
          <li key={`s${e.project}${e.section}`}>
            {projectName(e.project)} spec, {e.body === null ? "delete section" : "section"} <b>{e.section}</b>
            {e.body !== null && <pre style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>{e.body}</pre>}
          </li>
        ))}
      </ul>
      {p.state === "applied" && <Outcome result={p.result} />}
      {successor !== null && (
        <div className="muted" style={{ fontSize: 13, marginTop: 8 }}>
          Replaced by proposal {successor}
        </div>
      )}
      {p.state === "failed" && (
        <div className="s-bell" style={{ fontSize: 13, marginTop: 8 }}>
          {String((p.result as { error?: string } | null)?.error ?? "failed")}
        </div>
      )}
      {pending && (
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button className="btn bell" type="button" disabled={action.busy} onClick={() => action.run(() => api(`/api/proposals/${p.id}/apply`, { body: {} }))}>
            Go
          </button>
          <button className="btn" type="button" onClick={() => onEdit(`About proposal ${p.id}: `)}>
            Edit
          </button>
          <button className="btn" type="button" disabled={action.busy} onClick={() => action.run(() => api(`/api/proposals/${p.id}/discard`, { body: {} }))}>
            Discard
          </button>
        </div>
      )}
      {action.error && (
        <div className="s-bell" style={{ fontSize: 13, marginTop: 8 }}>
          {action.error}
        </div>
      )}
    </div>
  );
}

function Message({
  m,
  proposals,
  known,
  queued,
  target,
  onEdit,
  onCancel,
}: {
  target: boolean;
  m: ThreadMessage;
  proposals: Proposal[];
  known: ReadonlySet<string>;
  queued: boolean;
  onEdit: (t: string) => void;
  onCancel: () => void;
}) {
  const r = ROLE[m.role];
  return (
    <div
      id={`m${m.id}`}
      className="talk-msg"
      style={{
        padding: "14px 0",
        borderTop: "1px solid var(--line2)",
        ...(target ? { boxShadow: "inset 3px 0 0 var(--lamp)", paddingLeft: 12, background: "var(--mention-bg)" } : {}),
      }}
    >
      <div className="mono talk-msg-who" style={{ fontSize: 12, color: r.color, paddingTop: 3 }}>
        {r.label}
        <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>
          {clock(m.createdAt)}
        </div>
        {queued && (
          <div style={{ fontSize: 11, marginTop: 3, color: "var(--amber)" }} title="Sent while the watchman was replying and not read yet">
            queued
            <button
              type="button"
              className="btn"
              style={{ marginLeft: 6, fontSize: 11, padding: "0 6px" }}
              title="Remove this message before the watchman reads it"
              onClick={onCancel}
            >
              cancel
            </button>
          </div>
        )}
      </div>
      <div className="talk-msg-body" style={{ fontSize: 15, lineHeight: 1.55, color: m.role === "system" ? "var(--soft)" : "var(--text)" }}>
        {m.role === "watchman" && m.turnLog && <TurnCallsFor messageId={m.id} />}
        <Markdown text={m.body} known={known} />
        {proposals.map((p) => (
          <ProposalCard key={p.id} p={p} onEdit={onEdit} />
        ))}
      </div>
    </div>
  );
}

// Text taken back from the conversation goes ahead of what is already typed: it was written first.
const joinText = (...parts: string[]) => parts.filter((p) => p.trim()).join("\n\n");

interface Pasted {
  file: File;
  url: string;
}

export function Composer({
  threadId,
  busy,
  turnId,
  returned,
  initial,
  draftKey,
  onSent,
  onStopped,
}: {
  threadId: number | null;
  busy: boolean;
  turnId: number | null;
  returned: { text: string } | null;
  initial: string;
  draftKey: number;
  onSent: (sent: { threadId: number; created: boolean; messageId: number }) => void;
  onStopped: () => void;
}) {
  const [text, setText] = useState(initial);
  const [pasted, setPasted] = useState<Pasted[]>([]);
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  const action = useAction();
  const stop = useAction();
  const stopAndEdit = () =>
    stop.run(async () => {
      const { texts } = await api<{ texts: string[] }>(`/api/watchman-turns/${turnId}/withdraw`, { body: {} }).finally(onStopped);
      setText((typed) => joinText(...texts, typed));
    });
  useEffect(() => {
    if (returned) setText((typed) => joinText(returned.text, typed));
  }, [returned]);
  // A touch screen would open its keyboard the moment the page loads.
  const touch = useMediaQuery("(pointer: coarse)");
  useEffect(() => {
    setText(initial);
  }, [initial, draftKey]);
  const pasteImages = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imageFilesOf(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    const { accepted, problem } = checkImages(
      pasted.map((p) => p.file),
      files,
    );
    setPasteProblem(problem);
    setPasted((have) => [...have, ...accepted.map((file) => ({ file, url: URL.createObjectURL(file) }))]);
  };
  const forget = (p: Pasted) => {
    URL.revokeObjectURL(p.url);
    setPasted((have) => have.filter((x) => x !== p));
    setPasteProblem(null);
  };
  const send = () =>
    action.run(async () => {
      void stop.run(async () => {});
      const images = await Promise.all(pasted.map(async (p) => ({ type: p.file.type, data: await toBase64(p.file) })));
      const view = await api<ThreadView>(threadId === null ? "/api/threads" : `/api/threads/${threadId}/messages`, {
        body: images.length ? { message: text, images } : { message: text },
      });
      setText("");
      for (const p of pasted) URL.revokeObjectURL(p.url);
      setPasted([]);
      onSent({ threadId: view.thread.id, created: threadId === null, messageId: Math.max(0, ...view.messages.map((m) => m.id)) });
    });
  return (
    <div style={{ padding: "14px var(--talk-pad) 20px", borderTop: "1px solid var(--line)", flexShrink: 0, background: "var(--bg2)" }}>
      {busy && (
        <div className="mono" style={{ fontSize: 12, color: "var(--amber)", display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
          <span className="pulse" style={{ width: 8, height: 8, borderRadius: 4, background: "var(--lamp)" }} />
          <span style={{ flexGrow: 1 }}>the watchman is replying… messages you send now are answered next</span>
          {turnId !== null && (
            <button
              type="button"
              className="btn sm"
              disabled={stop.busy}
              title="Stop this reply and put the message it was answering back in the box"
              onClick={() => void stopAndEdit()}
            >
              Stop and edit
            </button>
          )}
        </div>
      )}
      {pasted.length > 0 && (
        <div className="pasted-images">
          {pasted.map((p) => (
            <span key={p.url} className="pasted-image">
              <img src={p.url} alt="Pasted image to send" />
              <button type="button" aria-label="Remove image" title="Remove image" onClick={() => forget(p)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <MentionInput
        value={text}
        onChange={setText}
        onSubmit={() => void send()}
        onPaste={pasteImages}
        extraToSend={pasted.length > 0}
        label="Message the watchman"
        placeholder="Message the watchman"
        disabled={action.busy}
        autoFocus={!touch}
      />
      {(action.error || stop.error || pasteProblem) && (
        <div className="s-bell" role="alert" style={{ fontSize: 13, marginTop: 6 }}>
          {action.error ?? stop.error ?? pasteProblem}
        </div>
      )}
    </div>
  );
}

export function useFollowEnd(threadId: number | null, target: number | null, data: ThreadView | null) {
  const column = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const loaded = !!data;
  const pane = useRef<HTMLDivElement>(null);
  const toEnd = () => pane.current?.scrollTo({ top: pane.current.scrollHeight });
  useEffect(() => {
    const el = pane.current;
    if (!el) return;
    const onScroll = () => {
      following.current = atEnd({ scrollY: el.scrollTop, viewport: el.clientHeight, height: el.scrollHeight });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  // Every growth of the conversation (a reply, the watchman's live calls, a proposal) keeps the end in view while the reader follows it.
  useEffect(() => {
    following.current = !target;
    if (target || !loaded || !column.current) return;
    toEnd();
    const watch = new ResizeObserver(() => following.current && toEnd());
    watch.observe(column.current);
    return () => watch.disconnect();
  }, [threadId, target, loaded]);
  // New data follows too: a background tab draws no frames, so the size watcher alone would only catch up when it is shown.
  useLayoutEffect(() => {
    if (following.current && !target) toEnd();
  }, [data, target]);
  useEffect(() => {
    if (target && loaded) document.getElementById(`m${target}`)?.scrollIntoView({ block: "center" });
  }, [target, loaded]);
  const followEnd = () => {
    following.current = true;
    toEnd();
  };
  return { pane, column, followEnd };
}

const SHOWN = 40;

export function Messages({
  threadId,
  view,
  target = null,
  onEdit,
  onReturn,
}: {
  threadId: number;
  view: { data: ThreadView | null; error: string | null; reload: () => void };
  target?: number | null;
  onEdit: (text: string) => void;
  onReturn: (text: string) => void;
}) {
  const cancel = useAction();
  const projects = useApi<ProjectSummary[]>("/api/projects");
  const known = useMemo(() => new Set((projects.data ?? []).map((p) => p.project.id as string)), [projects.data]);
  const [all, setAll] = useState(false);
  const v = view.data;
  const older = target !== null && v !== null && !v.messages.slice(-SHOWN).some((m) => m.id === target);
  const messages = v ? (all || older ? v.messages : v.messages.slice(-SHOWN)) : [];
  return (
    <>
      {view.error && (
        <div className="s-bell" style={{ padding: "12px 0" }}>
          {view.error}
        </div>
      )}
      {v && v.messages.length > messages.length && (
        <button
          type="button"
          className="mono"
          onClick={() => setAll(true)}
          style={{ fontSize: 11.5, padding: "10px 0", background: "none", border: 0, color: "var(--amber)", cursor: "pointer" }}
        >
          {v.messages.length - messages.length} earlier messages · show
        </button>
      )}
      {messages.map((m) => (
        <Fragment key={m.id}>
          {v!.sessionStarts.indexOf(m.id) > 0 && (
            <div className="mono muted session-mark" role="separator">
              new session
            </div>
          )}
          <Message
            m={m}
            target={m.id === target}
            proposals={v!.proposals.filter((p) => p.messageId === m.id)}
            known={known}
            queued={v!.queued.includes(m.id)}
            onEdit={onEdit}
            onCancel={() =>
              cancel.run(async () => {
                await api(`/api/threads/${threadId}/messages/${m.id}`, { method: "DELETE" });
                onReturn(m.body);
                view.reload();
              })
            }
          />
        </Fragment>
      ))}
      {cancel.error && (
        <div className="s-bell" style={{ fontSize: 13, padding: "6px 0" }}>
          {cancel.error}
        </div>
      )}
      {v?.busy && (
        <div className="talk-live">
          <div className="talk-live-gutter" />
          <div style={{ flexGrow: 1, minWidth: 0 }}>
            <LiveTurnCalls threadId={threadId} />
          </div>
        </div>
      )}
    </>
  );
}
