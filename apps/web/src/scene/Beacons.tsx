import { useRefName } from "../lib/project-names";
import type { ProjectDetail, UnitView } from "../api";
import { sha } from "../lib/format";
import { GitMerge, Hammer, Map as MapIcon, ShieldCheck } from "lucide-react";
import { type Light, type Stage, byRunOrder, depLine, elsewhereAfter, isBuild, runNumber, stages, startsAfter } from "../lib/units";
import { Link } from "../ui/Link";
import { Castle, SceneDefs } from "./Tower";

const XS = { plan: 456, work: 636, judge: 816, merge: 996 } as const;
const ROW = 56;
const TOP = 80;
const MIN_HEIGHT = 440;
// The keep stays beside the first rows, where the landed units' lines end, however far down the view goes.
const CASTLE_Y = 32;
const TONE_STROKE = { amber: "var(--lamp)", bell: "var(--bell)", pine: "var(--pine)", muted: "var(--faint)" } as const;
const mono = { fontFamily: "JetBrains Mono, monospace", fontSize: 12 } as const;

function Beacon({ x, y, stage }: { x: number; y: number; stage: Stage }) {
  const text = (fill: string) =>
    stage.label ? (
      <text x={x + 20} y={y + 5} style={{ ...mono, fill }}>
        {stage.label}
      </text>
    ) : null;
  switch (stage.light) {
    case "lit":
      return (
        <g>
          <circle cx={x} cy={y} r="16" fill="url(#yg-lamp)" />
          <circle cx={x} cy={y} r="6.5" style={{ fill: "var(--lamp)" }} />
        </g>
      );
    case "flame":
      return (
        <g>
          <circle className="breathe" cx={x} cy={y} r="30" fill="url(#yg-lamp)" />
          <circle cx={x} cy={y} r="14" fill="none" style={{ stroke: "var(--lamp)" }} strokeOpacity=".5" />
          <circle cx={x} cy={y} r="8.5" fill="none" style={{ stroke: "var(--lamp)" }} strokeWidth="2" className="statemap-pulse" />
          <circle className="flame" cx={x} cy={y} r="8.5" style={{ fill: "var(--lamp)" }} />
          {text("var(--amber-text)")}
        </g>
      );
    case "bell":
      return (
        <g>
          <circle className="bellglow" cx={x} cy={y} r="30" fill="url(#yg-bell)" />
          <g className="swing">
            <path d={`M${x} ${y - 19} L${x} ${y - 11}`} style={{ stroke: "var(--timber)" }} strokeWidth="1.2" />
            <path d={`M${x - 8} ${y + 7} Q${x} ${y - 15} ${x + 8} ${y + 7} L${x + 11} ${y + 11} L${x - 11} ${y + 11} Z`} style={{ fill: "var(--bell)" }} />
          </g>
          {text("var(--bell-text)")}
        </g>
      );
    case "ember":
      return (
        <g>
          <circle className="ember" cx={x} cy={y} r="18" fill="url(#yg-bell)" />
          <circle className="ember" cx={x} cy={y} r="6.5" style={{ fill: "var(--bell-text)" }} />
          {text("var(--bell-text)")}
        </g>
      );
    case "wait":
      return (
        <g>
          <circle cx={x} cy={y} r="6.5" style={{ fill: "var(--beacon-off)", stroke: "var(--lamp)" }} strokeWidth="1.5" strokeDasharray="2 3" />
          {text("var(--muted)")}
        </g>
      );
    default:
      return <circle cx={x} cy={y} r="6.5" style={{ fill: "var(--beacon-off)", stroke: "var(--beacon-off-line)" }} strokeWidth="1.5" />;
  }
}

const reached = (l: Light) => l === "lit" || l === "flame" || l === "bell";

export function visibleUnits(d: ProjectDetail): UnitView[] {
  const work = d.units.filter((u) => isBuild(u) && u.state !== "dropped");
  const landed = work.filter((u) => u.state === "merged");
  const rest = work.filter((u) => u.state !== "merged");
  const later = (u: UnitView) => u.state === "waiting" || runNumber(d, u) !== null;
  return [...landed.slice(-4), ...rest.filter((u) => !later(u)), ...rest.filter(later).sort(byRunOrder(d))];
}

// The ground that carries the keep once the view outgrows it. Its left flank stays right of the merge column's labels.
function KeepHill({ height }: { height: number }) {
  const top = CASTLE_Y + 326;
  const foot = height - 30;
  const upper = top + (foot - top) * 0.35;
  const lower = foot - (foot - top) * 0.25;
  return (
    <path
      className="keep-hill"
      d={`M1132 ${top} L1348 ${top} C 1366 ${upper} 1370 ${lower} 1440 ${foot - 10} L1440 ${foot} L1050 ${foot} C 1120 ${lower} 1110 ${upper} 1132 ${top} Z`}
      style={{ fill: "var(--ridge2)" }}
    />
  );
}

export function Beacons({ d, now }: { d: ProjectDetail; now: number }) {
  const refName = useRefName();
  const units = visibleUnits(d);
  const height = Math.max(MIN_HEIGHT, TOP + units.length * ROW + 40);
  const rowY = new Map(units.map((u, i) => [u.id, TOP - 5 + i * ROW]));
  const landedEarlier = d.units.filter((u) => isBuild(u) && u.state === "merged").length - units.filter((u) => u.state === "merged").length;
  return (
    <svg
      viewBox={`0 0 1440 ${height}`}
      role="img"
      aria-label={`Beacon chains for ${units.length} units from plan to work, judge and merge, ending at the ${d.repos[0]?.target ?? d.repos[0]?.defaultBranch ?? "main"} keep`}
      style={{ display: "block", width: "100%", height: "auto" }}
    >
      <SceneDefs />
      <path
        d={`M0 ${height - 30} C 260 ${height - 48} 520 ${height - 36} 780 ${height - 44} S 1200 ${height - 54} 1440 ${height - 42} L1440 ${height} L0 ${height} Z`}
        style={{ fill: "var(--ridge2)" }}
      />
      <g style={{ ...mono, fill: "var(--muted)" }} textAnchor="middle">
        {(Object.entries(XS) as [keyof typeof XS, number][]).map(([name, x]) => {
          const Icon = { plan: MapIcon, work: Hammer, judge: ShieldCheck, merge: GitMerge }[name];
          return (
            <g key={name}>
              <Icon x={x - name.length * 3.6 - 22} y={23} size={16} strokeWidth={1.75} color="var(--muted)" aria-hidden="true" />
              <text x={x + 8} y="36">
                {name}
              </text>
            </g>
          );
        })}
      </g>
      {height > MIN_HEIGHT && <KeepHill height={height} />}
      <Castle
        x={1240}
        y={CASTLE_Y}
        name={d.repos[0]?.target ?? d.repos[0]?.defaultBranch ?? "main"}
        line1={d.lastLanded ? `${sha(d.lastLanded.sha)} · U${d.lastLanded.seq}` : "nothing landed yet"}
        line2={d.repos.map((r) => r.id).join(", ")}
        glow={!!d.lastLanded}
      />
      {landedEarlier > 0 && (
        <text x="36" y="44" style={{ ...mono, fill: "var(--muted)" }}>
          +{landedEarlier} landed earlier
        </text>
      )}
      {units.map((u) => {
        const y = rowY.get(u.id)!;
        const st = stages(d, u, now);
        const xs = st.map((s) => XS[s.name]);
        const lastReached = st.reduce((acc, s, i) => (reached(s.light) ? i : acc), 0);
        const ember = st.findIndex((s) => s.light === "ember");
        const landed = u.state === "merged";
        const place = runNumber(d, u);
        const under = startsAfter(d, u, refName) ?? elsewhereAfter(d, u, refName);
        return (
          <g key={u.id}>
            {place !== null && (
              <text x="22" y={y + 5} textAnchor="end" style={{ ...mono, fontSize: 14, fontWeight: 500, fill: "var(--amber-text)" }}>
                <title>{`Number ${place} to run`}</title>
                {place}
              </text>
            )}
            <Link className="beacon-label" to={`/p/${d.project.id}/u/${u.seq}`} tabIndex={0}>
              <text x="36" y={y + 5} style={{ fontFamily: "Zen Kaku Gothic New, sans-serif", fontSize: 15, fill: "var(--text)" }}>
                <tspan style={{ ...mono, fontSize: 12.5, fill: "var(--muted)" }}>U{u.seq} </tspan>
                {u.title.length > 44 ? `${u.title.slice(0, 43)}…` : u.title}
                {d.repos.length > 1 && u.repoId && <tspan style={{ ...mono, fontSize: 11.5, fill: "var(--muted)" }}>{`  ${u.repoId}`}</tspan>}
              </text>
              {under && (
                <text x="36" y={y + 23} style={{ ...mono, fontSize: 11.5, fill: "var(--muted)" }}>
                  {under.length > 58 ? `${under.slice(0, 57)}…` : under}
                </text>
              )}
            </Link>
            <path d={`M${xs[0]} ${y} L${landed ? 1166 : xs[lastReached]} ${y}`} style={{ stroke: "var(--seg-lit)" }} strokeWidth="2.5" />
            {ember > 0 && <path d={`M${xs[ember - 1]} ${y} L${xs[ember]} ${y}`} style={{ stroke: "var(--seg-ember)" }} strokeWidth="2.5" />}
            {!landed && <path d={`M${xs[Math.max(lastReached, ember)]} ${y} L${xs[3]} ${y}`} style={{ stroke: "var(--seg-dark)" }} strokeWidth="2.5" />}
            {st.map((s) => {
              const beacon = (
                <>
                  <title>
                    {s.href ? (s.name === "work" || s.name === "judge" ? `Open the ${s.name} agent run` : `Open U${u.seq}`) : `${s.name}: no run yet`}
                  </title>
                  <circle cx={XS[s.name]} cy={y} r="20" fill="transparent" />
                  <Beacon x={XS[s.name]} y={y} stage={s} />
                </>
              );
              return s.href ? (
                <Link key={s.name} to={s.href} tabIndex={0} aria-label={`U${u.seq} ${s.name}: open`}>
                  {beacon}
                </Link>
              ) : (
                <g key={s.name}>{beacon}</g>
              );
            })}
          </g>
        );
      })}
      <defs>
        {(["amber", "bell", "pine", "muted"] as const).map((tone) => (
          <marker key={tone} id={`dep-arrow-${tone}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L8 4 L0 8 z" style={{ fill: TONE_STROKE[tone] }} />
          </marker>
        ))}
      </defs>
      {d.deps.map((dep) => {
        const y1 = rowY.get(dep.unitId as never);
        const y2 = rowY.get(dep.dependsOn as never);
        if (y1 === undefined || y2 === undefined) return null;
        const a = d.units.find((u) => u.id === dep.unitId)!;
        const line = depLine(d, dep);
        // Drawn from the unit being waited on to the one that builds on it, so the dashes travel the way the release will.
        const path = `M${XS.merge - 6} ${y2 + 6} C ${XS.merge - 90} ${y2 + 40} ${XS.plan + 100} ${y1 - 30} ${XS.plan + 6} ${y1 - 4}`;
        return (
          <Link
            key={`${dep.unitId}-${dep.dependsOn}`}
            to={`/p/${d.project.id}/u/${a.seq}?tab=deps`}
            tabIndex={0}
            aria-label={`${line.label}: open its dependencies`}
          >
            <title>{line.label}</title>
            <path d={path} fill="none" stroke="transparent" strokeWidth="16" />
            <path
              className={line.moving ? "signal" : undefined}
              d={path}
              fill="none"
              style={{ stroke: TONE_STROKE[line.tone] }}
              strokeWidth="1.5"
              strokeDasharray="3 7"
              opacity={line.moving ? 0.9 : 0.4}
              markerEnd={`url(#dep-arrow-${line.tone})`}
            />
          </Link>
        );
      })}
    </svg>
  );
}
