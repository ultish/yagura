import type { DisagreementAction, DisagreementChoices } from "@yagura/core";
import { useState } from "react";
import { api, useApi } from "../api";
import { Inline } from "../lib/markdown";
import { Link } from "./Link";
import { useAction } from "./rows";

// One way to say "I disagree", wherever the thing is shown: a story line, the repo browser's panel, a file in a diff.
export interface DisagreeOption {
  ref: string;
  text: string;
  // Code quotes are shown as typed, not read as markdown.
  plain?: boolean;
}

const GENERAL: DisagreeOption = { ref: "general", text: "General: the approach as a whole, or something not listed here" };

const field = { background: "var(--bg)", border: "1px solid var(--btnline)", borderRadius: 4, padding: "7px 10px", fontSize: 14, width: "100%" } as const;

export function DisagreeButton({ onClick, disabled, title }: { onClick: () => void; disabled?: boolean; title?: string }) {
  return (
    <button className="btn sm story-disagree quiet" type="button" onClick={onClick} disabled={disabled} title={title}>
      Disagree…
    </button>
  );
}

export function DisagreeForm({
  unit,
  options,
  initial,
  hint,
  where,
  onDone,
}: {
  unit: { projectId: string; seq: number };
  options: DisagreeOption[];
  initial?: string;
  hint?: string;
  // Set where the unit's story is not in view: after recording, say where the disagreement went.
  where?: boolean;
  onDone: () => void;
}) {
  const choices = [...options, GENERAL];
  const [ref, setRef] = useState(initial ?? options[0]!.ref);
  const [reason, setReason] = useState("");
  const path = `/api/projects/${unit.projectId}/units/${unit.seq}/disagreements`;
  const offered = useApi<DisagreementChoices>(path);
  const [picked, setPicked] = useState<DisagreementAction | null>(null);
  const choice = offered.data && (picked && offered.data.choices.includes(picked) ? picked : offered.data.choices[0]!);
  // What became of it, once recorded here.
  const [recorded, setRecorded] = useState<string | null>(null);
  const save = useAction();
  const id = `disagree-${options[0]!.ref}`;
  const label: Record<DisagreementAction, string> = {
    fix: `Fix it in this unit. ${offered.data?.fix ?? ""}`,
    "follow-up": "Plan a follow-up unit that fixes it forward (trunk is never rewritten)",
    note: "Only record it: later verifiers of this repo read it as context",
  };
  if (recorded !== null)
    return (
      <div className="story-form">
        Recorded on U{unit.seq}. {recorded} <Link to={`/p/${unit.projectId}/u/${unit.seq}`}>See it in U{unit.seq}'s story →</Link>{" "}
        <button type="button" className="diff-open" onClick={onDone}>
          Close
        </button>
      </div>
    );
  return (
    <form
      className="story-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!choice) return;
        const about = ref === GENERAL.ref ? "the unit as a whole" : options.find((o) => o.ref === ref)!.text;
        void save.run(async () => {
          const made = await api<{ delivery: string | null }>(path, { body: { ref, about, reason, action: choice } });
          if (!where) return onDone();
          setRecorded(
            made.delivery ??
              (choice === "follow-up" ? "The project lead will plan a follow-up unit for it." : "Later verifiers of this repo will read it as context."),
          );
        });
      }}
    >
      <fieldset>
        <legend>About which part?</legend>
        {choices.map((o) => (
          <label key={o.ref} className="story-choice">
            <input type="radio" name={`${id}-about`} checked={ref === o.ref} onChange={() => setRef(o.ref)} />
            <span className={o.plain ? "mono" : undefined}>{o.plain ? o.text : <Inline text={o.text} />}</span>
          </label>
        ))}
        {hint && <div className="muted">{hint}</div>}
      </fieldset>
      <label className="story-field">
        Why
        <textarea
          id={`${id}-why`}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          required
          rows={3}
          placeholder="What is wrong, in your words. It is kept with the decision and shown to the agents that act on it."
          style={field}
        />
      </label>
      <fieldset>
        <legend>What should happen</legend>
        {offered.data?.choices.map((c) => (
          <label key={c} className="story-choice">
            <input type="radio" name={`${id}-then`} checked={choice === c} onChange={() => setPicked(c)} />
            <span>{label[c]}</span>
          </label>
        ))}
        {offered.error && <div className="s-bell">{offered.error}</div>}
      </fieldset>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button className="btn sm lamp" type="submit" disabled={save.busy || !choice || !reason.trim()}>
          Record disagreement
        </button>
        <button className="btn sm" type="button" onClick={onDone}>
          Cancel
        </button>
        {save.error && <span className="s-bell">{save.error}</span>}
      </div>
    </form>
  );
}
