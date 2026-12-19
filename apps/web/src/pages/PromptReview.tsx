import { useEffect, useState } from "react";
import { api, useApi } from "../api";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { Link } from "../ui/Link";
import { useAction } from "../ui/rows";
import { Diff } from "./PromptVersions";

interface Suggestion {
  id: number;
  role: string;
  kind: "notes" | "guidance";
  cause: string;
  text: string;
  why: string;
  units: number[];
  state: "open" | "accepted" | "rejected";
  before: string;
  after: string;
  replacesDefault: boolean;
  stale: boolean;
}

interface Review {
  id: number;
  state: "queued" | "running" | "done" | "failed" | "stopped";
  units: number[];
  summary: string | null;
  error: string | null;
  findings: { cause: string; units: number[]; text: string }[];
  suggestions: Suggestion[];
  startedAt: string;
}

const ROLE: Record<string, string> = { planner: "Project lead", worker: "Worker", judge: "Judge", lead: "Unit lead" };
const CAUSE: Record<string, string> = {
  "worker-lacked-information": "The worker lacked information",
  judge: "The judge lacked information or was wrong",
  "unclear-goal": "The goal or acceptance was unclear",
  "unit-lead": "The unit lead's decision",
  environment: "Environment, not a prompt problem",
  "correct-catch": "A correct catch, no change needed",
};

function Units({ projectId, units }: { projectId: string; units: number[] }) {
  return (
    <span className="mono" style={{ display: "inline-flex", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
      {units.map((u) => (
        <Link key={u} to={`/p/${projectId}/u/${u}`}>
          U{u}
        </Link>
      ))}
    </span>
  );
}

function SuggestionCard({ projectId, s, decided }: { projectId: string; s: Suggestion; decided: () => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const action = useAction();
  // A refusal means what the card shows is out of date, so it reloads either way.
  const decide = (decision: "accept" | "reject", body: object) =>
    action.run(async () => {
      try {
        await api(`/api/prompt-suggestions/${s.id}/${decision}`, { method: "POST", body });
        setEdit(null);
      } finally {
        decided();
      }
    });
  const seen = s.kind === "guidance" ? { before: s.before } : {};
  const after = edit === null ? s.after : s.kind === "guidance" ? `${edit.trimEnd()}\n` : `${[s.before.trimEnd(), edit.trim()].filter(Boolean).join("\n")}\n`;
  return (
    <div
      data-suggestion
      style={{ border: "1px solid var(--line)", borderRadius: 6, padding: "10px 14px", display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
    >
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <strong>{ROLE[s.role] ?? s.role}</strong>
        <span className="mono muted" style={{ fontSize: 11.5 }}>
          {s.kind === "notes" ? "add to this project's notes" : "replace the guidance"} · {CAUSE[s.cause] ?? s.cause}
        </span>
        {s.state !== "open" && (
          <span className={`mono ${s.state === "accepted" ? "s-pine" : "muted"}`} style={{ marginLeft: "auto", fontSize: 12 }}>
            {s.state}
          </span>
        )}
      </div>
      <div style={{ fontSize: 13.5, overflowWrap: "anywhere" }}>{s.why}</div>
      <div style={{ fontSize: 13 }}>
        Based on <Units projectId={projectId} units={s.units} />
      </div>
      {s.replacesDefault && s.state === "open" && (
        <div className="s-bell" style={{ fontSize: 13 }}>
          This replaces the whole guidance for this project: future default updates will no longer reach this project.
        </div>
      )}
      {s.stale && (
        <div className="s-bell" style={{ fontSize: 13 }}>
          The guidance changed since this was suggested. Edit it against what it says now, or reject it.
        </div>
      )}
      {edit !== null && (
        <textarea
          aria-label={`Edit the suggestion for the ${ROLE[s.role] ?? s.role}`}
          rows={s.kind === "guidance" ? 16 : 3}
          value={edit}
          onChange={(e) => setEdit(e.target.value)}
          style={{
            width: "100%",
            boxSizing: "border-box",
            font: "12.5px/1.55 var(--mono, monospace)",
            background: "var(--bg2)",
            color: "var(--text)",
            border: "1px solid var(--btnline)",
            borderRadius: 4,
            padding: 10,
          }}
        />
      )}
      <Diff before={s.before} after={after} same="No difference from what is there now." />
      {s.state === "open" && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {edit === null ? (
            <>
              <button type="button" className="btn sm" disabled={action.busy || s.stale} onClick={() => decide("accept", seen)}>
                Accept
              </button>
              <button type="button" className="btn sm" disabled={action.busy} onClick={() => setEdit(s.text)}>
                Edit
              </button>
              <button type="button" className="btn sm" disabled={action.busy} onClick={() => decide("reject", {})}>
                Reject
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn sm" disabled={action.busy || !edit.trim()} onClick={() => decide("accept", { text: edit, ...seen })}>
                Accept edited
              </button>
              <button type="button" className="btn sm" disabled={action.busy} onClick={() => setEdit(null)}>
                Cancel edit
              </button>
            </>
          )}
        </div>
      )}
      {action.error && <div className="s-bell">{action.error}</div>}
    </div>
  );
}

function Result({ projectId, review, reload, onChange }: { projectId: string; review: Review; reload: () => void; onChange: () => void }) {
  const action = useAction();
  const units = `${review.units.length} unit${review.units.length === 1 ? "" : "s"}`;
  const under = review.state === "queued" || review.state === "running";
  const open = review.suggestions.filter((s) => s.state === "open");
  const resolved = review.suggestions.filter((s) => s.state !== "open");
  const storageKey = `prompt-review.${projectId}.${review.id}.resolved`;
  const decided = () => {
    reload();
    onChange();
  };
  const card = (s: Suggestion) => <SuggestionCard key={s.id} projectId={projectId} s={s} decided={decided} />;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      <div className="mono muted" style={{ fontSize: 12 }}>
        {new Date(review.startedAt).toLocaleString()} ·{" "}
        {review.state === "queued"
          ? "Waiting for a free agent"
          : review.state === "running"
            ? `Reading ${units} · ${review.findings.length} findings and ${review.suggestions.length} suggestions so far`
            : `${review.state} · ${units} read`}
      </div>
      {under && (
        <button
          type="button"
          className="btn sm"
          style={{ alignSelf: "flex-start" }}
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              await api(`/api/prompt-reviews/${review.id}/stop`, { method: "POST", body: {} });
              reload();
            })
          }
        >
          Stop
        </button>
      )}
      {review.error && <div className="s-bell">{review.error}</div>}
      {review.summary && <div style={{ fontSize: 14, overflowWrap: "anywhere" }}>{review.summary}</div>}
      {review.state === "done" && !review.suggestions.length && <div className="muted">No suggestions.</div>}
      {open.map(card)}
      <CollapsibleSection key={storageKey} storageKey={storageKey} title="Resolved" count={resolved.length}>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>{resolved.map(card)}</div>
      </CollapsibleSection>
      {review.findings.length > 0 && (
        <div>
          <h3 className="h2">Causes found</h3>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 13, overflowWrap: "anywhere" }}>
            {review.findings.map((f, i) => (
              <li key={i}>
                <strong>{CAUSE[f.cause] ?? f.cause}.</strong> {f.text} <Units projectId={projectId} units={f.units} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {action.error && <div className="s-bell">{action.error}</div>}
    </div>
  );
}

// `prompts` changes whenever the page's guidance or notes do: a suggestion's diff is against them, and saving one records no event.
export function PromptReviews({ projectId, prompts, onChange }: { projectId: string; prompts?: string; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const path = `/api/projects/${projectId}/prompt-reviews`;
  const reviews = useApi<Review[]>(path, { poll: busy ? 2000 : undefined });
  const latest = reviews.data?.[0];
  const under = latest?.state === "queued" || latest?.state === "running";
  if (under !== busy) setBusy(under);
  const action = useAction();
  const { reload } = reviews;
  useEffect(() => reload(), [prompts, reload]);
  return (
    <section
      aria-label="Prompt review"
      className="panel"
      style={{ padding: "12px 16px", border: "1px solid var(--line)", borderRadius: 6, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
    >
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <h2 className="h2">Prompt review</h2>
        <span className="muted" style={{ fontSize: 13 }}>
          An agent reads the units that were sent back and suggests changes. Nothing changes until you accept it.
        </span>
        <button
          type="button"
          className="btn sm"
          style={{ marginLeft: "auto" }}
          disabled={action.busy || under || !reviews.data}
          onClick={() =>
            action.run(async () => {
              await api(path, { method: "POST", body: {} });
              reviews.reload();
            })
          }
        >
          Review prompts
        </button>
      </div>
      {(action.error ?? reviews.error) && <div className="s-bell">{action.error ?? reviews.error}</div>}
      {latest && <Result key={latest.id} projectId={projectId} review={latest} reload={reviews.reload} onChange={onChange} />}
    </section>
  );
}
