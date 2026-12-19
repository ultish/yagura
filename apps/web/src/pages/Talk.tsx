import { CollapsibleSection } from "../ui/CollapsibleSection";
import { useProjectName } from "../lib/project-names";
import { useEffect, useState, type ReactNode } from "react";
import { MessagesSquare, PanelRight } from "lucide-react";
import { api, navigate, useApi, useQuery, type ProjectSummary, type Thread, type ThreadView } from "../api";
import { needsYou } from "../lib/scene";
import { startedBy } from "../lib/proposal-result";
import { PANELS, useMediaQuery } from "../lib/media";
import { Composer, Messages, useFollowEnd } from "../ui/Conversation";
import { Link } from "../ui/Link";
import { Slideout } from "../ui/Slideout";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { useAction } from "../ui/rows";
import { contextUsed } from "../lib/context";

// An open conversation is alive (a filled lamp); a closed one is history (an empty ring).
function StateDot({ open }: { open: boolean }) {
  return (
    <span
      role="img"
      aria-label={open ? "open" : "closed"}
      style={{
        flexShrink: 0,
        width: 8,
        height: 8,
        borderRadius: 4,
        boxSizing: "border-box",
        background: open ? "var(--lamp)" : "transparent",
        border: open ? 0 : "1.5px solid var(--faint)",
      }}
    />
  );
}

function ThreadList({ current, bare }: { current: number | null; bare?: boolean }) {
  const projectName = useProjectName();
  const threads = useApi<(Thread & { busy: boolean })[]>("/api/threads");
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const bulk = useAction();
  const list = threads.data ?? [];
  const open = list.filter((t) => t.state === "open");
  const closed = list.filter((t) => t.state !== "open");
  const selected = open.filter((t) => picked.has(t.id));
  const others = open.filter((t) => t.id !== current);
  const closeThreads = (ids: number[]) =>
    bulk.run(async () => {
      const results = await Promise.allSettled(ids.map((id) => api(`/api/threads/${id}/state`, { body: { state: "closed" } })));
      threads.reload();
      setPicked(new Set());
      setConfirming(false);
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed > 0) throw new Error(`${failed} of ${ids.length} conversations could not be closed`);
    });
  const toggle = (id: number) =>
    setPicked((p) => {
      const next = new Set(p);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const allPicked = open.length > 0 && selected.length === open.length;
  return (
    <nav aria-label="Conversations" className={bare ? "talk-bare" : "talk-side talk-list"}>
      <Link className="btn lamp" to="/talk" style={{ marginBottom: 6 }}>
        New conversation
      </Link>
      {open.length > 0 && (
        <>
          <div className="mono muted" style={{ fontSize: 11.5, padding: "12px 8px 6px", display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              aria-label="Select all open"
              checked={allPicked}
              onChange={() => setPicked(allPicked ? new Set() : new Set(open.map((t) => t.id)))}
            />
            <span>OPEN · {open.length}</span>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", padding: "0 8px 6px" }}>
            {selected.length > 0 && (
              <button type="button" className="btn sm" disabled={bulk.busy} onClick={() => closeThreads(selected.map((t) => t.id))}>
                Close selected
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              disabled={bulk.busy || others.length === 0}
              title="Close every open conversation except the one you are viewing"
              onClick={() => setConfirming(true)}
            >
              Close all open
            </button>
          </div>
          {bulk.error && (
            <div className="s-bell" style={{ fontSize: 13, padding: "0 8px 6px" }}>
              {bulk.error}
            </div>
          )}
          {open.map((t) => row(t))}
        </>
      )}
      <CollapsibleSection
        key={current === null ? "list" : "sidebar"}
        storageKey={current === null ? "conversations.closed" : "talk.conversations.closed"}
        title="Closed"
        count={closed.length}
      >
        {closed.map((t) => row(t))}
      </CollapsibleSection>
      <ConfirmDialog
        open={confirming}
        title="Close all open conversations"
        confirmLabel={`Close ${others.length} open`}
        busy={bulk.busy}
        error={bulk.error}
        onConfirm={() => closeThreads(others.map((t) => t.id))}
        onCancel={() => setConfirming(false)}
      >
        Move {others.length} open {others.length === 1 ? "conversation" : "conversations"} to Closed. The one you are viewing stays open. Closed conversations
        stay as history, and a reply in progress is stopped.
      </ConfirmDialog>
    </nav>
  );

  function row(t: Thread & { busy: boolean }) {
    const isOpen = t.state === "open";
    return (
      <div key={t.id} style={{ display: "flex", alignItems: "flex-start", gap: 4 }}>
        {isOpen && (
          <input
            type="checkbox"
            aria-label={`Select ${t.title}`}
            checked={picked.has(t.id)}
            onChange={() => toggle(t.id)}
            style={{ marginTop: 12, marginLeft: 8, flexShrink: 0 }}
          />
        )}
        <Link
          to={`/talk/${t.id}`}
          aria-current={t.id === current ? "page" : undefined}
          style={{
            display: "block",
            flex: 1,
            minWidth: 0,
            textDecoration: "none",
            color: isOpen ? "var(--text)" : "var(--muted)",
            background: t.id === current ? "var(--panel)" : "transparent",
            borderRadius: 4,
            padding: "9px 10px",
          }}
        >
          <div style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 14 }}>
            <StateDot open={isOpen} />
            <span>{t.title}</span>
          </div>
          <div className="mono muted" style={{ fontSize: 11.5, marginTop: 2, paddingLeft: 16 }}>
            {t.busy ? "replying…" : t.projects.map(projectName).join(", ") || "no projects"}
          </div>
        </Link>
      </div>
    );
  }
}

function ThreadControls({ threadId, v, busy, onChanged }: { threadId: number; v: ThreadView; busy: boolean; onChanged: () => void }) {
  const autonomy = useAction();
  const session = useAction();
  const open = v.thread.state === "open";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <h2 className="h2">Conversation</h2>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <span className="mono muted" style={{ fontSize: 12 }}>
          autonomy
        </span>
        <span
          role="radiogroup"
          aria-label="Autonomy"
          style={{ display: "inline-flex", border: "1px solid var(--btnline)", borderRadius: 999, overflow: "hidden" }}
        >
          {(["propose", "go"] as const).map((a) => (
            <button
              key={a}
              type="button"
              role="radio"
              aria-checked={v.thread.autonomy === a}
              title={a === "go" ? "Apply the watchman's proposals without waiting for Go" : "Nothing starts until you say Go"}
              disabled={autonomy.busy}
              onClick={() =>
                autonomy.run(async () => {
                  await api(`/api/threads/${threadId}/autonomy`, { body: { autonomy: a } });
                  onChanged();
                })
              }
              className="mono"
              style={{
                fontSize: 12,
                border: 0,
                padding: "4px 10px",
                cursor: "pointer",
                background: v.thread.autonomy === a ? "var(--lamp)" : "transparent",
                color: v.thread.autonomy === a ? "#141018" : "var(--muted)",
              }}
            >
              {a}
            </button>
          ))}
        </span>
      </div>
      {v.session && (
        <span
          className="mono muted"
          style={{ fontSize: 12 }}
          title="The watchman's context at its last turn; a new session starts when it passes the roll point"
        >
          session · {contextUsed(v.session.contextPeak, (n) => `${Math.round(n / 1000)}k`)} of {Math.round(v.session.rollAt / 1000)}k
        </span>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn sm"
          disabled={!v.session || busy || session.busy}
          title="Start the watchman fresh from yagura's records on the next message. Decisions, questions, spec, and messages stay. Typing /clear does the same."
          onClick={() =>
            session.run(async () => {
              await api(`/api/threads/${threadId}/clear`, { body: {} });
              onChanged();
            })
          }
        >
          New session
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={session.busy}
          title={
            open
              ? "Move this conversation to Closed. It stays as history, and writing in it again reopens it. A reply in progress is stopped."
              : "Move this conversation back to Open."
          }
          onClick={() =>
            session.run(async () => {
              await api(`/api/threads/${threadId}/state`, { body: { state: open ? "closed" : "open" } });
              onChanged();
            })
          }
        >
          {open ? "Close" : "Reopen"}
        </button>
      </div>
      <Link
        to="/prompts?role=watchman"
        className="mono"
        style={{ fontSize: 12 }}
        title="The guidance the watchman follows in every conversation; edit it there"
      >
        watchman's guidance →
      </Link>
      {(autonomy.error || session.error) && (
        <span className="s-bell" style={{ fontSize: 13 }}>
          {autonomy.error ?? session.error}
        </span>
      )}
    </div>
  );
}

function Ledger({ v, controls, bare }: { v: ThreadView; controls: ReactNode; bare?: boolean }) {
  const projectName = useProjectName();
  const active = v.decisions.filter((d) => d.supersededBy === null).length;
  const open = v.questions.filter((q) => q.answer === null);
  const started = v.proposals
    .filter((p) => p.state === "applied")
    .flatMap((p) => startedBy(p.result).units)
    .filter((u, i, all) => all.findIndex((x) => x.project === u.project && x.seq === u.seq) === i);
  const dot = (s: ProjectSummary) =>
    needsYou(s) ? "var(--bell)" : s.running || s.planning ? "var(--lamp)" : s.project.state === "closed" ? "var(--pine)" : "var(--beacon-off-line)";
  const projectRow = (s: ProjectSummary) => (
    <Link
      key={s.project.id}
      to={`/p/${s.project.id}`}
      style={{
        display: "flex",
        gap: 10,
        alignItems: "center",
        padding: "8px 0",
        borderTop: "1px solid var(--line2)",
        textDecoration: "none",
        color: "var(--text)",
      }}
    >
      <span style={{ width: 10, height: 10, borderRadius: 5, background: dot(s), flexShrink: 0 }} />
      <span className="mono" style={{ fontSize: 13 }}>
        {s.project.name}
      </span>
      <span className="muted" style={{ fontSize: 12.5 }}>
        {s.project.state === "active" ? `${s.running} running · ${s.workCounts.landed ?? 0} landed` : s.project.state}
      </span>
    </Link>
  );
  const closed = v.projects.filter((s) => s.project.state === "closed");
  const key = `talk.${v.thread.id}.projects.closed`;
  return (
    <aside aria-label="Thread records" className={bare ? "talk-bare talk-bare-ledger" : "talk-side talk-ledger"}>
      {controls}
      <div>
        <h2 className="h2">Projects</h2>
        {v.projects.length === 0 && <div className="empty">None yet. Say Go on a proposal.</div>}
        {v.projects.filter((s) => s.project.state !== "closed").map(projectRow)}
        <CollapsibleSection key={key} storageKey={key} title="Closed" count={closed.length}>
          {closed.map(projectRow)}
        </CollapsibleSection>
      </div>
      {started.length > 0 && (
        <div>
          <h2 className="h2">Units started</h2>
          {started.map((u) => (
            <Link
              key={`${u.project}${u.seq}`}
              to={`/p/${u.project}/u/${u.seq}`}
              className="mono"
              style={{ display: "block", padding: "6px 0", borderTop: "1px solid var(--line2)", fontSize: 13 }}
            >
              {projectName(u.project)} U{u.seq}
            </Link>
          ))}
        </div>
      )}
      <div>
        <div className="gh">
          <h2 className="h2">Decisions</h2>
          <span className="n">
            {active} active{v.decisions.length > active ? ` · ${v.decisions.length - active} superseded` : ""}
          </span>
        </div>
        <div style={{ borderTop: "1px solid var(--line2)", paddingTop: 4 }}>
          {v.decisions.length === 0 && (
            <div className="muted" style={{ fontSize: 13, padding: "6px 0" }}>
              Nothing settled yet.
            </div>
          )}
          {v.decisions.map((d) => {
            const sup = d.supersededBy !== null;
            return (
              <div
                key={d.id}
                style={{
                  display: "flex",
                  gap: 10,
                  padding: "5px 0",
                  fontSize: 13,
                  lineHeight: 1.45,
                  color: sup ? "var(--faint)" : "var(--text)",
                  textDecoration: sup ? "line-through" : "none",
                }}
              >
                <span className="mono" style={{ fontSize: 12, color: sup ? "var(--faint)" : "var(--amber)", width: 34, flexShrink: 0 }}>
                  D{d.id}
                </span>
                <span>{d.text}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div>
        <div className="gh">
          <h2 className="h2">Open questions</h2>
          <span className="n">{open.length}</span>
        </div>
        {open.map((q) => (
          <div key={q.id} style={{ display: "flex", gap: 10, padding: "5px 0", fontSize: 13, borderTop: "1px solid var(--line2)" }}>
            <span className="mono" style={{ fontSize: 12, color: "var(--bell-text)", width: 34, flexShrink: 0 }}>
              Q{q.id}
            </span>
            <span>{q.text}</span>
          </div>
        ))}
      </div>
    </aside>
  );
}

export function Talk({ threadId }: { threadId: number | null }) {
  const query = useQuery();
  const say = query.get("say") ?? "";
  const view = useApi<ThreadView>(threadId === null ? null : `/api/threads/${threadId}`);
  const narrow = useMediaQuery(PANELS);
  const [panel, setPanel] = useState<"list" | "records" | null>(null);
  useEffect(() => setPanel(null), [threadId, narrow]);
  const busy = view.data?.busy ?? false;
  const [draft, setDraft] = useState({ text: say, key: 0 });
  const [returned, setReturned] = useState<{ text: string } | null>(null);
  // A link to one message (from search) opens the thread at that message, not at its end.
  const target = Number(query.get("m")) || null;
  const { pane, column, followEnd } = useFollowEnd(threadId, target, view.data);
  useEffect(() => {
    setDraft({ text: say, key: Date.now() });
  }, [say, threadId]);

  const v = view.data;
  return (
    <main className="talk">
      {!narrow && <ThreadList current={threadId} />}
      <section style={{ flexGrow: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column", background: "var(--bg2)" }}>
        {narrow && (
          <div className="talk-bar">
            <button type="button" className="btn sm talk-bar-btn" aria-haspopup="dialog" onClick={() => setPanel("list")}>
              <MessagesSquare size={16} strokeWidth={1.75} aria-hidden="true" />
              Conversations
            </button>
            {v && (
              <button type="button" className="btn sm talk-bar-btn" aria-haspopup="dialog" onClick={() => setPanel("records")}>
                <PanelRight size={16} strokeWidth={1.75} aria-hidden="true" />
                Records
              </button>
            )}
          </div>
        )}
        <div ref={pane} className="talk-pane">
          {threadId === null ? (
            <div style={{ padding: "28px var(--talk-pad)", flexGrow: 1 }}>
              <h1 className="serif" style={{ margin: 0, fontSize: 28, fontWeight: 600 }}>
                Talk to the watch
              </h1>
              <p className="muted" style={{ maxWidth: 640, fontSize: 15, lineHeight: 1.6 }}>
                Describe what you want built or changed. The watchman asks only what it must, records every decision, and proposes projects for you to start
                with. Mention anything with @: a project, a unit like @orders/U3, one agent run like @orders/A7, a thread, or a repo.
              </p>
            </div>
          ) : (
            <>
              <div
                style={{
                  padding: "18px var(--talk-pad) 12px",
                  display: "flex",
                  alignItems: "baseline",
                  gap: 14,
                  borderBottom: "1px solid var(--line)",
                  flexWrap: "wrap",
                }}
              >
                <h1 className="serif" style={{ margin: 0, fontSize: 26, fontWeight: 600 }}>
                  {v?.thread.title ?? "…"}
                </h1>
                <span className="mono muted" style={{ fontSize: 12 }}>
                  thread {threadId}
                </span>
                {v && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      padding: "1px 9px",
                      borderRadius: 999,
                      border: `1px solid ${v.thread.state === "open" ? "var(--lamp)" : "var(--faint)"}`,
                      color: v.thread.state === "open" ? "var(--amber-text)" : "var(--muted)",
                    }}
                  >
                    {v.thread.state === "open" ? "open" : "closed"}
                  </span>
                )}
              </div>
              {v && v.thread.state !== "open" && (
                <div
                  className="muted"
                  style={{ padding: "8px var(--talk-pad)", fontSize: 13, background: "var(--panel)", borderBottom: "1px solid var(--line)" }}
                >
                  This conversation is closed and kept as history. Writing in it reopens it.
                </div>
              )}
              <div ref={column} style={{ flexGrow: 1, padding: "0 var(--talk-pad)" }}>
                <Messages
                  threadId={threadId}
                  view={view}
                  target={target}
                  onEdit={(t) => setDraft({ text: t, key: Date.now() })}
                  onReturn={(text) => setReturned({ text })}
                />
              </div>
            </>
          )}
        </div>
        <Composer
          threadId={threadId}
          busy={busy}
          turnId={v?.turnId ?? null}
          returned={returned}
          onStopped={view.reload}
          initial={draft.text}
          draftKey={draft.key}
          onSent={(sent) => {
            if (sent.created) navigate(`/talk/${sent.threadId}`);
            followEnd();
          }}
        />
      </section>
      {!narrow &&
        (v ? (
          <Ledger v={v} controls={<ThreadControls threadId={threadId!} v={v} busy={busy} onChanged={view.reload} />} />
        ) : (
          <aside aria-hidden className="talk-side talk-ledger" />
        ))}
      {narrow && (
        <>
          <Slideout open={panel === "list"} onClose={() => setPanel(null)} label="Conversations" side="left">
            <ThreadList current={threadId} bare />
          </Slideout>
          {v && (
            <Slideout open={panel === "records"} onClose={() => setPanel(null)} label="Records" side="right">
              <Ledger v={v} controls={<ThreadControls threadId={threadId!} v={v} busy={busy} onChanged={view.reload} />} bare />
            </Slideout>
          )}
        </>
      )}
    </main>
  );
}
