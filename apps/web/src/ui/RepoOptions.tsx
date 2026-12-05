import { useState, type ReactNode } from "react";
import { api, type Repo } from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAction } from "./rows";
import { SaveBar } from "./SaveBar";

const field = { background: "var(--bg)", border: "1px solid var(--btnline)", borderRadius: 4, padding: "5px 8px", fontSize: 13 } as const;

function Option({ title, help, children }: { title: string; help: ReactNode; children: ReactNode }) {
  return (
    <div className="item setting" style={{ alignItems: "flex-start" }}>
      <div className="body">
        <div className="goal" style={{ fontSize: 15 }}>
          {title}
        </div>
        <div className="setting-help">{help}</div>
      </div>
      <div className="actions" style={{ alignItems: "center" }}>
        {children}
      </div>
    </div>
  );
}

type MovePlan = {
  from: string;
  to: string;
  branch: string;
  remote: "empty" | "same" | "behind" | "ahead" | "diverged" | "unreachable";
  commits: number;
  branches: number;
  blockers: string[];
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function MoveSummary({ plan }: { plan: MovePlan }) {
  if (plan.blockers.length)
    return (
      <>
        <p>Yagura cannot move this repo to that address yet:</p>
        <ul>
          {plan.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      </>
    );
  const copy =
    plan.commits > 0
      ? `Yagura will copy ${plural(plan.commits, "commit")} on ${plan.branch} (${plural(plan.branches, "branch")} in all, and the tags) to it, check that it matches, and only then switch.`
      : "It already has everything yagura has, so nothing needs copying.";
  return (
    <>
      <p>
        Change the address from <span className="mono">{plan.from}</span> to <span className="mono">{plan.to}</span>.
      </p>
      <p>{copy}</p>
      <p className="muted">From then on yagura fetches from and lands work to the new address. The old one is left as it is.</p>
    </>
  );
}

const routeOf = (repo: Repo) => (repo.forge === "none" ? "push" : repo.forge);

const ROUTE_HELP: Record<string, string> = {
  gh: "Each finished unit becomes a GitHub pull request, and yagura merges it through GitHub once the judge approves, CI passes and you say so.",
  glab: "Each finished unit becomes a GitLab merge request, and yagura merges it through GitLab once the judge approves, CI passes and you say so.",
  push: "No pull request and no review on the forge: when you approve a unit, yagura pushes the merge straight to the default branch. Only choose this where that is fine.",
};

// How a repo is reached and how its work lands; the rest of its settings are in the lists below.
export function RepoOptions({ repo, onSaved }: { repo: Repo; onSaved: () => void }) {
  const [url, setUrl] = useState(repo.url);
  const [route, setRoute] = useState<string>(routeOf(repo));
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const [plan, setPlan] = useState<MovePlan | null>(null);
  const changed = { ...(url.trim() !== repo.url ? { url } : {}), ...(route !== routeOf(repo) ? { route } : {}) };
  const dirty = Object.keys(changed).length > 0;
  const save = () =>
    action.run(async () => {
      await api(`/api/repos/${repo.id}/options`, { body: changed });
      setPlan(null);
      setSaved(true);
      onSaved();
    });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        if (!("url" in changed)) return void save();
        void action.run(async () => setPlan(await api<MovePlan>(`/api/repos/${repo.id}/move-check`, { body: { url } })));
      }}
    >
      <Option
        title="Address"
        help="The git URL yagura clones, fetches and lands work to. To move to a new one (say, after creating the repo on GitHub), type it here: yagura checks it first, copies the history across, and switches only if that worked."
      >
        <input aria-label="Address" className="mono" value={url} onChange={(e) => setUrl(e.target.value)} style={{ ...field, width: 360 }} />
      </Option>
      <Option title="How work lands" help={ROUTE_HELP[route]}>
        <select aria-label="How work lands" value={route} onChange={(e) => setRoute(e.target.value)} style={field}>
          <option value="gh">GitHub pull requests</option>
          <option value="glab">GitLab merge requests</option>
          <option value="push">Push straight to the default branch</option>
        </select>
      </Option>
      <SaveBar label={"url" in changed ? "Check the new address…" : "Save"} dirty={dirty} busy={action.busy} saved={saved} error={action.error} />
      <ConfirmDialog
        open={plan !== null}
        title="Move this repo to a new address?"
        confirmLabel="Copy and switch"
        confirmDisabled={!plan || plan.blockers.length > 0}
        busy={action.busy}
        error={action.error}
        onConfirm={() => void save()}
        onCancel={() => setPlan(null)}
      >
        {plan && <MoveSummary plan={plan} />}
      </ConfirmDialog>
    </form>
  );
}
