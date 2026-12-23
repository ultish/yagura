import { useEffect, useRef, useState, type ReactNode } from "react";
import { streamUrl, useApi } from "../api";
import { shotGroups, shotSummary, type Shot, type UnitShots } from "../lib/shots";
import { Link } from "./Link";

const STRIP = 6;
const src = (id: number) => streamUrl(`/api/artifacts/${id}`);

export function useShots(projectId: string, seq: number): UnitShots | null {
  const [comparing, setComparing] = useState(false);
  const { data } = useApi<UnitShots>(`/api/projects/${projectId}/units/${seq}/shots`, comparing ? { poll: 2000 } : {});
  const waiting = !!data?.comparing;
  useEffect(() => setComparing(waiting), [waiting]);
  return data;
}

const verdict = (s: Shot) =>
  s.change === "new" ? "no earlier picture" : s.percent === null ? "changed" : `${s.percent < 1 ? s.percent.toFixed(1) : Math.round(s.percent)}% changed`;

function Thumb({ shot, more, onOpen }: { shot: Shot; more?: number; onOpen: () => void }) {
  return (
    <button type="button" className="shot" onClick={onOpen}>
      <span className="shot-crop">
        {/* Shifted only once loaded: before that it has no height, so the shift would put it out of view and a lazy image out of view never loads. */}
        <img src={src(shot.after)} alt="" loading="lazy" onLoad={(e) => (e.currentTarget.style.marginTop = `${-100 * shot.top}%`)} />
      </span>
      <span className="shot-text">
        <b>{shot.subject}</b>
        {shot.variant && <span>{shot.variant}</span>}
        <span>{verdict(shot)}</span>
        {!!more && (
          <span>
            and {more} more version{more === 1 ? "" : "s"}
          </span>
        )}
      </span>
    </button>
  );
}

// Both sides open at the change; after that each scrolls on its own.
function Side({ label, id, shot }: { label: string; id: number; shot: Shot }) {
  const frame = useRef<HTMLDivElement>(null);
  const place = () => {
    const f = frame.current;
    if (f) f.scrollTop = shot.top * f.clientWidth;
  };
  useEffect(place, [id, shot.top]);
  return (
    <figure>
      <figcaption>
        {label}{" "}
        <a href={src(id)} target="_blank" rel="noreferrer">
          full size
        </a>
      </figcaption>
      <div ref={frame} className="shot-frame" tabIndex={0} role="group" aria-label={`${label}, ${shot.subject}`}>
        <img src={src(id)} alt={`${label}: ${shot.subject} ${shot.variant}`} onLoad={place} />
      </div>
    </figure>
  );
}

function Viewer({ shots, at, onMove, onClose }: { shots: Shot[]; at: number; onMove: (at: number) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  const s = shots[at]!;
  const step = (by: number) => onMove((at + by + shots.length) % shots.length);
  return (
    <dialog
      ref={dialog}
      className="shot-viewer"
      aria-label="Compare a screenshot"
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") step(-1);
        if (e.key === "ArrowRight") step(1);
      }}
    >
      <div className="shot-panel">
        <div className="shot-bar">
          <b>{[s.subject, s.variant].filter(Boolean).join(", ")}</b>
          <span className="muted">
            {verdict(s)} · {at + 1} of {shots.length} · from <Link to={`/a/${s.attemptId}`}>the agent that took it</Link>
          </span>
          <button type="button" className="btn sm" onClick={() => step(-1)}>
            Previous
          </button>
          <button type="button" className="btn sm" onClick={() => step(1)}>
            Next
          </button>
          <button type="button" className="btn sm" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <div className="shot-sides">
          {s.before === null ? (
            <p className="muted">There is no earlier picture of this screen to compare with.</p>
          ) : (
            <Side label="Before" id={s.before} shot={s} />
          )}
          <Side label="After" id={s.after} shot={s} />
        </div>
      </div>
    </dialog>
  );
}

export function ShotStrip({ data, tab }: { data: UnitShots | null; tab: string }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!data?.shots.length) return null;
  const clear = data.shots.filter((s) => s.change === "new" || s.change === "changed");
  return (
    <div className="shot-strip">
      {clear.length > 0 && (
        <div className="shot-grid">
          {shotGroups(clear)
            .slice(0, STRIP)
            .map((g) => (
              <Thumb key={g.first.name} shot={g.first} more={g.count - 1} onOpen={() => setOpen(clear.indexOf(g.first))} />
            ))}
        </div>
      )}
      <div className="muted shot-sum">
        {shotSummary(data)}{" "}
        <Link to={tab} keepScroll>
          See all {data.shots.length}
        </Link>
      </div>
      {open !== null && clear[open] && <Viewer shots={clear} at={open} onMove={setOpen} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function ScreensTab({ data }: { data: UnitShots | null }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!data) return <div className="muted">Loading…</div>;
  if (!data.shots.length) return <div className="muted">No screenshots: this unit's runs saved none, or a clean-up deleted them.</div>;
  const grid = (list: Shot[]) => (
    <div className="shot-grid big">
      {list.map((s) => (
        <Thumb key={s.name} shot={s} onOpen={() => setOpen(data.shots.indexOf(s))} />
      ))}
    </div>
  );
  const of = (...changes: Shot["change"][]) => data.shots.filter((s) => changes.includes(s.change));
  const [clear, slight, same] = [of("new", "changed"), of("slight"), of("same")];
  return (
    <section aria-label="Screenshots">
      <p className="muted shot-sum">{shotSummary(data)}</p>
      {clear.length > 0 && grid(clear)}
      <Fold label="Changed slightly" list={slight} grid={grid} />
      <Fold label="Look the same" list={same} grid={grid} />
      {open !== null && data.shots[open] && <Viewer shots={data.shots} at={open} onMove={setOpen} onClose={() => setOpen(null)} />}
    </section>
  );
}

function Fold({ label, list, grid }: { label: string; list: Shot[]; grid: (list: Shot[]) => ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!list.length) return null;
  return (
    <details className="shot-fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {label} ({list.length})
      </summary>
      {open && grid(list)}
    </details>
  );
}
