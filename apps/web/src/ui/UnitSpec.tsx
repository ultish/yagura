import { Markdown } from "../lib/markdown";

export type SpecAcceptance = string | { outcome: string; proof?: string };

const outcome = (a: SpecAcceptance) => (typeof a === "string" ? a : a.outcome);

export function UnitSpec({ goal, acceptance, context }: { goal: string; acceptance: SpecAcceptance[]; context: string[] }) {
  return (
    <dl className="unit-spec">
      <div>
        <dt>Goal</dt>
        <dd>
          <Markdown text={goal} breaks />
        </dd>
      </div>
      <div>
        <dt>Acceptance</dt>
        <dd>
          {acceptance.length ? (
            <ul>
              {acceptance.map((a, i) => (
                <li key={i}>
                  <Markdown text={outcome(a)} breaks />
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted">none written</span>
          )}
        </dd>
      </div>
      <div>
        <dt>Context</dt>
        <dd>
          {context.length ? (
            <ul>
              {context.map((c, i) => (
                <li key={i}>
                  <Markdown text={c} breaks />
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted">none written</span>
          )}
        </dd>
      </div>
    </dl>
  );
}
