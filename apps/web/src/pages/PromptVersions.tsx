import { useState } from "react";
import { useApi } from "../api";
import { lineDiff } from "../lib/linediff";

interface Version {
  sha: string | null;
  text: string | null;
  current: boolean;
  units: number;
  sentBack: number;
  rounds: number;
  disagreements: number;
  reverted: number;
}

export const HISTORY_ROLES = ["planner", "worker", "judge", "lead"];

export function Diff({ before, after, same }: { before: string; after: string; same: string }) {
  const changed = lineDiff(before, after).filter((l) => l.kind !== "same");
  if (!changed.length)
    return (
      <div className="muted" style={{ fontSize: 13 }}>
        {same}
      </div>
    );
  return (
    <div data-diff className="mono" style={{ fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
      {changed.map((l, i) => (
        <div key={i} className={l.kind === "add" ? "s-pine" : "s-bell"} style={{ textDecoration: l.kind === "del" ? "line-through" : undefined }}>
          {l.kind === "add" ? "+ " : "- "}
          {l.text}
        </div>
      ))}
    </div>
  );
}

const COLUMNS = [
  ["units", "Units"],
  ["sentBack", "Sent back"],
  ["rounds", "Rounds of changes"],
  ["disagreements", "Disagreements"],
  ["reverted", "Reverted or broke trunk"],
] as const;

type Known = Version & { sha: string; text: string; name: string };

function Versions({ title, versions }: { title: string; versions: Version[] }) {
  let n = 0;
  const rows = versions.map((v) => ({ ...v, name: v.sha === null ? "unknown" : `v${++n}` }));
  const known = rows.filter((v): v is Known => v.sha !== null && v.text !== null);
  const current = Math.max(
    known.findIndex((v) => v.current),
    0,
  );
  const [picked, setPicked] = useState<{ from?: string; to?: string; open?: string }>({});
  const from = known.find((v) => v.sha === picked.from) ?? known[current > 0 ? current - 1 : 1] ?? known[current];
  const to = known.find((v) => v.sha === picked.to) ?? known[current];
  const open = known.find((v) => v.sha === picked.open);
  const select = (label: string, value: Known, key: "from" | "to") => (
    <select aria-label={label} value={value.sha} onChange={(e) => setPicked((p) => ({ ...p, [key]: e.target.value }))}>
      {known.map((v) => (
        <option key={v.sha} value={v.sha}>
          {v.name} {v.text === "" ? "no notes" : v.sha.slice(0, 8)}
        </option>
      ))}
    </select>
  );
  return (
    <section aria-label={title} style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <h2 className="h2">{title}</h2>
      <div className="hub-table-wrap">
        <table className="hub-table">
          <thead>
            <tr>
              <th>Version</th>
              {COLUMNS.map(([key, label]) => (
                <th key={key}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((v) => (
              <tr key={v.sha ?? "unknown"}>
                <th scope="row" style={{ whiteSpace: "nowrap" }}>
                  {v.sha === null ? (
                    <span className="muted" title="Runs from before yagura recorded which version they got">
                      {v.name}
                    </span>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        aria-expanded={picked.open === v.sha}
                        title="Show this version's text"
                        onClick={() => setPicked((p) => ({ ...p, open: p.open === v.sha ? undefined : v.sha! }))}
                      >
                        {v.name} <span className="mono muted">{v.text === "" ? "no notes" : v.sha.slice(0, 8)}</span>
                      </button>
                      {v.current && <span className="mono s-amber"> current</span>}
                    </>
                  )}
                </th>
                {COLUMNS.map(([key]) => (
                  <td key={key}>{v[key]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && (
        <div>
          <div className="muted" style={{ fontSize: 13 }}>
            {open.name} {open.sha}
          </div>
          <pre className="mono" style={{ margin: "4px 0 0", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--soft)" }}>
            {open.text}
          </pre>
        </div>
      )}
      {known.length > 1 && from && to && (
        <>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
            Compare {select("Compare from", from, "from")} to {select("Compare to", to, "to")}
          </div>
          <Diff before={from.text} after={to.text} same="No difference." />
        </>
      )}
    </section>
  );
}

export function PromptVersions({ projectId, role }: { projectId: string; role: string }) {
  const history = useApi<{ guidance: Version[]; notes: Version[] }>(`/api/prompts/history?project=${projectId}&role=${role}`);
  if (history.error) return <div className="s-bell">{history.error}</div>;
  if (!history.data) return <div className="muted">Loading versions…</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
      <div className="muted" style={{ fontSize: 13 }}>
        How work went under each version. A unit counts under every version that ran on it; a send-back counts against the version whose work was judged.
      </div>
      <Versions title="Guidance versions" versions={history.data.guidance} />
      <Versions title="Note versions" versions={history.data.notes} />
    </div>
  );
}
