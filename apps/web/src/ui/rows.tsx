import { useProjectName } from "../lib/project-names";
import { DropButton } from "./DropButton";
import { useId, useState, type ReactNode } from "react";
import { api, useNow, type BellItem } from "../api";
import { ReadRequest } from "./ReadRequest";
import { gateOptionLabel, ifUnanswered, longGateOptions } from "../lib/gates";
import { Inline } from "../lib/markdown";
import { Link } from "./Link";

export function useAction(): { busy: boolean; error: string | null; run: (fn: () => Promise<unknown>) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    busy,
    error,
    run: async (fn) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
  };
}

// A goal can hold its own links (mentions), and an anchor cannot hold another, so the row's link lies over the title
// instead of around it, and the title's own links sit above it.
function GoalLink({ to, children }: { to: string; children: ReactNode }) {
  const id = useId();
  return (
    <>
      <Link className="goal-cover" to={to} tabIndex={0} aria-labelledby={id} />
      <span className="goal-link" id={id}>
        {children}
      </span>
    </>
  );
}

export function Row({
  seq,
  goal,
  to,
  tag,
  why,
  status,
  tone,
  facts,
  actions,
  extra,
  below,
  id,
  highlight,
  stacked,
}: {
  seq: ReactNode;
  goal: ReactNode;
  to?: string;
  tag?: ReactNode;
  why?: ReactNode;
  status?: ReactNode;
  tone?: string;
  facts?: ReactNode;
  actions?: ReactNode;
  extra?: ReactNode;
  // Full width under the whole row, for a panel that needs more room than the middle column.
  below?: ReactNode;
  // Lets a page link to one row, and mark it as the one it was sent to.
  id?: string;
  highlight?: boolean;
  // The actions take their own line under the text instead of a column beside it.
  stacked?: boolean;
}) {
  return (
    <div className={`item${highlight ? " picked" : ""}${stacked ? " stacked" : ""}`} id={id}>
      <span className="seq">{seq}</span>
      <div className="body">
        <div className="goal">
          {to ? <GoalLink to={to}>{goal}</GoalLink> : goal}
          {tag}
        </div>
        {why && <div className="item-why">{why}</div>}
        {status && <div className={`status s-${tone ?? "muted"}`}>{status}</div>}
        {facts && <div className="facts">{facts}</div>}
        {extra}
      </div>
      {actions && <div className="actions">{actions}</div>}
      {below && <div className="item-below">{below}</div>}
    </div>
  );
}

export function NoteForm({
  label,
  placeholder,
  submit,
  onDone,
}: {
  label: string;
  placeholder: string;
  submit: (note: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const [note, setNote] = useState("");
  const action = useAction();
  const id = `note-${label.replace(/\W+/g, "-")}`;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await submit(note);
          onDone();
        });
      }}
      style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}
    >
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <input
        id={id}
        autoFocus
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={placeholder}
        style={{ flexGrow: 1, minWidth: 240, background: "var(--bg)", border: "1px solid var(--btnline)", borderRadius: 4, padding: "7px 10px" }}
      />
      <button className="btn sm lamp" type="submit" disabled={action.busy}>
        {label}
      </button>
      <button className="btn sm" type="button" onClick={onDone}>
        Never mind
      </button>
      {action.error && (
        <span className="s-bell" style={{ fontSize: 13, width: "100%" }}>
          {action.error}
        </span>
      )}
    </form>
  );
}

export function DismissGate({ id, onDone }: { id: number | number[]; onDone?: () => void }) {
  const action = useAction();
  return (
    <>
      <button
        className="btn"
        type="button"
        disabled={action.busy}
        onClick={() => action.run(() => Promise.all([id].flat().map((i) => api(`/api/gates/${i}/dismiss`, { body: {} }))).then(onDone))}
      >
        Dismiss
      </button>
      {action.error && <span className="s-bell">{action.error}</span>}
    </>
  );
}

const threadOf = (question: string) => /thread (\d+)/.exec(question)?.[1] ?? null;

export function BellRow({ item, showProject }: { item: BellItem; showProject: boolean }) {
  const projectName = useProjectName();
  const action = useAction();
  const now = useNow(30_000);
  const [retrying, setRetrying] = useState(false);
  const where = (projectId: string, seq?: number) => (showProject ? `${projectName(projectId)}${seq ? ` · U${seq}` : ""}` : seq ? `U${seq}` : "");
  const answer = (id: number, a: string) => action.run(() => api(`/api/gates/${id}/answer`, { body: { answer: a } }));
  const error = action.error ? (
    <span className="s-bell" style={{ fontSize: 13 }}>
      {action.error}
    </span>
  ) : null;

  if (item.kind === "proposal")
    return (
      <Row
        seq={<Link to={`/talk/${item.threadId}`}>thread {item.threadId}</Link>}
        goal={<Inline text={item.summary} />}
        status={`Proposal ${item.proposalId} from “${item.threadTitle}” is waiting for Go.`}
        tone="bell"
        extra={error}
        actions={
          <>
            <button
              className="btn bell"
              type="button"
              disabled={action.busy}
              onClick={() => action.run(() => api(`/api/proposals/${item.proposalId}/apply`, { body: {} }))}
            >
              Go
            </button>
            <Link className="btn" to={`/talk/${item.threadId}`}>
              Open
            </Link>
          </>
        }
      />
    );

  if (item.kind === "blocked")
    return (
      <Row
        seq={<Link to={`/p/${item.projectId}/u/${item.unit.seq}`}>{where(item.projectId, item.unit.seq)}</Link>}
        goal={<Inline text={item.unit.title} />}
        status={<Inline text={`Blocked. ${item.reason ?? "No reason recorded."}`} />}
        tone="bell"
        facts={
          <span>
            {item.attempts} of {item.maxAttempts} tries used
          </span>
        }
        extra={
          <>
            {retrying && (
              <NoteForm
                label="Retry"
                placeholder="What should the next try do differently? (optional)"
                submit={(note) => api(`/api/projects/${item.projectId}/units/${item.unit.seq}/retry`, { body: { note } })}
                onDone={() => setRetrying(false)}
              />
            )}
            {error}
          </>
        }
        actions={
          !retrying && (
            <>
              <button className="btn" type="button" onClick={() => setRetrying(true)}>
                Retry with a note
              </button>
              <DropButton projectId={item.projectId} seq={item.unit.seq} agent={null} />
            </>
          )
        }
      />
    );

  const g = item.gate;
  const seq = item.unit ? (
    <Link to={`/p/${item.projectId}/u/${item.unit.seq}`}>{where(item.projectId, item.unit.seq)}</Link>
  ) : (
    <Link to={`/p/${item.projectId}`}>{showProject ? projectName(item.projectId) : "project"}</Link>
  );
  const thread = g.kind === "report" ? threadOf(g.question) : null;
  const unanswered = ifUnanswered(g, now);
  // The default is the likely answer; with a hold default, the action it holds back is.
  const primary = g.kind === "report" || !g.defaultOption ? null : g.defaultOption === "hold" ? g.options[0] : g.defaultOption;
  return (
    <Row
      seq={seq}
      goal={<Inline text={item.unit?.title ?? g.question} />}
      status={item.unit ? g.question : g.kind === "report" ? "Report posted in the conversation." : undefined}
      tone={g.kind === "report" ? "pine" : "bell"}
      facts={unanswered && <span>{unanswered}</span>}
      extra={error}
      stacked={longGateOptions(g.options)}
      actions={
        <>
          {thread && (
            <Link className="btn" to={`/talk/${thread}`}>
              Read
            </Link>
          )}
          {g.options.map((o) => (
            <button key={o} className={`btn${o === primary ? " bell" : ""}`} type="button" disabled={action.busy} onClick={() => answer(g.id, o)}>
              {gateOptionLabel(o)}
            </button>
          ))}
          <ReadRequest request={item.request} />
          <DismissGate id={g.id} />
        </>
      }
    />
  );
}
