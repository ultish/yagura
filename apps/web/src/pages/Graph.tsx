import { useProjectName } from "../lib/project-names";
import type { ProjectGraph } from "@yagura/core";
import { useApi } from "../api";
import { NODE_H, NODE_W, layoutGraph } from "../lib/graph-layout";
import { PageHead } from "../ui/PageHead";
import { Link } from "../ui/Link";

const TONE: Record<string, string> = {
  waiting: "var(--faint)",
  building: "var(--amber)",
  judging: "var(--amber)",
  ready: "var(--info)",
  merged: "var(--pine)",
  stuck: "var(--bell)",
  dropped: "var(--muted)",
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function Graph({ id }: { id: string }) {
  const projectName = useProjectName();
  const { data, error } = useApi<ProjectGraph>(`/api/projects/${id}/graph`);
  if (error)
    return (
      <main style={{ padding: 36 }} className="s-bell">
        {error}
      </main>
    );
  if (!data)
    return (
      <main style={{ padding: 36 }} className="muted">
        Loading {id}…
      </main>
    );
  const g = layoutGraph(data);
  return (
    <main>
      <PageHead className="wide">
        <div className="mono muted" style={{ fontSize: 12.5 }}>
          <Link to={`/p/${id}`}>← {projectName(id)}</Link>
          {" · "}
          {data.nodes.length} units · {data.edges.length} after-edges · boxes group units by the proposal or planning round that made them
        </div>
      </PageHead>
      <section style={{ padding: "20px 36px 48px", overflowX: "auto" }}>
        {!data.nodes.length && <div className="empty">No units yet.</div>}
        {data.nodes.length > 0 && (
          <svg width={g.width} height={g.height} role="img" aria-label={`Dependency graph of ${id}`} data-testid="unit-graph">
            <defs>
              <marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto">
                <path d="M0 0 L8 4 L0 8 z" fill="var(--faint)" />
              </marker>
            </defs>
            {g.boxes.map((b) => (
              <g key={b.group.key} data-group={b.group.key}>
                <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={8} fill="none" stroke="var(--line2)" strokeDasharray="6 4" />
                <text x={b.x + 14} y={b.y + 20} fill="var(--text)" fontSize={13} fontWeight={600}>
                  {clip(b.group.label, Math.floor(b.w / 7.5))}
                  <title>{b.group.label}</title>
                </text>
                {(b.group.detail || b.group.decisions.length > 0) && (
                  <text x={b.x + 14} y={b.y + 38} fill="var(--muted)" fontSize={11.5}>
                    {clip(b.group.detail ?? `decisions: ${b.group.decisions.map((x) => `D${x.id} ${x.text}`).join(" · ")}`, Math.floor(b.w / 6.5))}
                    <title>{b.group.decisions.map((x) => `D${x.id}: ${x.text}`).join("\n") || b.group.detail}</title>
                  </text>
                )}
              </g>
            ))}
            {g.edges.map((e) => {
              const mid = (e.x1 + e.x2) / 2;
              return (
                <path
                  key={`${e.from}-${e.to}`}
                  d={`M${e.x1} ${e.y1} C${mid} ${e.y1} ${mid} ${e.y2} ${e.x2} ${e.y2}`}
                  fill="none"
                  stroke="var(--faint)"
                  markerEnd="url(#arrow)"
                />
              );
            })}
            {g.nodes.map((n) => (
              <a key={n.seq} href={`/p/${id}/u/${n.seq}`} data-unit={n.seq} data-state={n.state}>
                <rect x={n.x} y={n.y} width={NODE_W} height={NODE_H} rx={6} fill="var(--panel)" stroke={TONE[n.state]} strokeWidth={1.5} />
                <text x={n.x + 10} y={n.y + 21} fill="var(--text)" fontSize={12.5}>
                  U{n.seq} · {clip(n.title, 24)}
                  <title>{n.title}</title>
                </text>
                <text x={n.x + 10} y={n.y + 40} fill={TONE[n.state]} fontSize={11.5}>
                  {n.state}
                  {n.repoId ? ` · ${n.repoId}` : ""}
                </text>
              </a>
            ))}
          </svg>
        )}
        {data.groups.some((x) => x.decisions.length > 0) && (
          <div style={{ marginTop: 24 }}>
            <h2 className="h2">Decisions behind each proposal</h2>
            {data.groups
              .filter((x) => x.decisions.length > 0)
              .map((x) => (
                <div key={x.key} style={{ marginTop: 10 }}>
                  <div>
                    {x.label}
                    {x.threadId !== null && (
                      <>
                        {" · "}
                        <Link to={`/talk/${x.threadId}`}>thread {x.threadId}</Link>
                      </>
                    )}
                  </div>
                  <ul className="muted">
                    {x.decisions.map((d) => (
                      <li key={d.id}>
                        D{d.id}: {d.text}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
          </div>
        )}
      </section>
    </main>
  );
}
