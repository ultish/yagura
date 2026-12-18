import { useProjectName } from "../lib/project-names";
import { upkeepMessage, type UpkeepAnswer } from "../lib/upkeep";
import { useEffect, useState } from "react";
import { api, useApi, type RepoView } from "../api";
import { clock, plural, sha } from "../lib/format";
import { GuideNotice } from "../ui/GuideNotice";
import { Link } from "../ui/Link";
import { Row, useAction } from "../ui/rows";
import { RepoOptions } from "../ui/RepoOptions";
import { ScopedSettings } from "../ui/settings";

const field = { background: "var(--bg)", border: "1px solid var(--btnline)", borderRadius: 4, padding: "7px 10px" } as const;

function repoStatus(v: RepoView): { text: string; tone: string } {
  return v.trunk ? { text: "Mirrored.", tone: "muted" } : { text: "Not mirrored yet; yagura fetches it on the first run.", tone: "muted" };
}

export function AddRepo({ onAdded }: { onAdded: (added: RepoView) => void }) {
  const [source, setSource] = useState("");
  const [added, setAdded] = useState<RepoView | null>(null);
  const [id, setId] = useState("");
  const [suggested, setSuggested] = useState("");
  const [route, setRoute] = useState("");
  const action = useAction();

  useEffect(() => {
    if (!source.trim()) return setSuggested("");
    const t = setTimeout(() => {
      api<{ id: string }>(`/api/repos/suggest-id?source=${encodeURIComponent(source)}`)
        .then((r) => setSuggested(r.id))
        .catch(() => undefined);
    }, 200);
    return () => clearTimeout(t);
  }, [source]);

  const add = () => {
    if (action.busy || !source.trim()) return;
    setAdded(null);
    void action.run(async () => {
      const chosen = route === "push" ? { land: "push" } : route ? { forge: route } : {};
      const created = await api<RepoView>("/api/repos", { body: { source, id: id.trim() || undefined, ...chosen } });
      setAdded(created);
      onAdded(created);
      setSource("");
      setId("");
    });
  };
  // Not a <form>: the new-project form holds this one, and a form inside a form submits the outer one.
  const enter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    add();
  };

  return (
    <div
      role="group"
      aria-label="Add a repo"
      style={{ display: "flex", flexDirection: "column", gap: 8, padding: "14px 0", borderTop: "1px solid var(--line2)" }}
    >
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <label htmlFor="repo-source" className="sr-only">
          Git URL
        </label>
        <input
          id="repo-source"
          className="mono"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          onKeyDown={enter}
          placeholder="git@gitlab:team/billing.git"
          style={{ ...field, flexGrow: 1, minWidth: 260, fontSize: 13 }}
        />
        <label htmlFor="repo-id" className="sr-only">
          Repo id
        </label>
        <input
          id="repo-id"
          className="mono"
          value={id}
          onChange={(e) => setId(e.target.value)}
          onKeyDown={enter}
          placeholder={suggested ? `id: ${suggested}` : "id"}
          style={{ ...field, width: 180, fontSize: 13 }}
        />
        <label htmlFor="repo-route" className="sr-only">
          How finished work gets merged
        </label>
        <select id="repo-route" value={route} onChange={(e) => setRoute(e.target.value)} style={{ ...field, fontSize: 13 }}>
          <option value="">Merge via: detect (GitHub.com or a known GitLab)</option>
          <option value="gh">Merge via: GitHub pull requests</option>
          <option value="glab">Merge via: GitLab merge requests</option>
          <option value="push">Merge via: push straight to main, no review</option>
        </select>
        <button className="btn lamp" type="button" onClick={add} disabled={action.busy || !source.trim()}>
          {action.busy ? "Reading…" : "Add repo"}
        </button>
      </div>
      <div className="muted" style={{ fontSize: 13 }}>
        yagura keeps its own copy of the repo; agents work on separate branches of it. Each finished unit becomes one pull or merge request, and "Merge via"
        says which kind. "Detect" works for github.com and for any GitLab host listed in the forge.glab_hosts setting; for any other address, such as an
        internal GitLab or GitHub Enterprise, pick GitHub or GitLab yourself. "Push straight to main" skips the pull request and any review, so choose it only
        for a repo where that is fine.
      </div>
      {action.error && (
        <div className="s-bell" style={{ fontSize: 13 }}>
          {action.error}
        </div>
      )}
      {added && (
        <div className="s-pine" style={{ fontSize: 13.5, display: "flex", flexDirection: "column", gap: 4 }}>
          <span>
            Added {added.repo.id} ({added.repo.defaultBranch} at {sha(added.trunk)}); it {added.route.text}. <Link to="/talk">Talk to the watch</Link> to start
            a project in it.
          </span>
          {added.notes?.map((n) => (
            <span key={n} className="s-bell">
              {n}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function Repos() {
  const projectName = useProjectName();
  const { data, error, reload } = useApi<RepoView[]>("/api/repos");
  const [settings, setSettings] = useState<string | null>(null);
  const upkeep = useAction();
  const [upkeepSaid, setUpkeepSaid] = useState<({ repo: string } & ReturnType<typeof upkeepMessage>) | null>(null);
  const hash = typeof location !== "undefined" ? decodeURIComponent(location.hash.slice(1)) : "";

  useEffect(() => {
    if (data && hash) document.getElementById(`repo-${hash}`)?.scrollIntoView({ block: "center" });
  }, [data, hash]);

  return (
    <main style={{ padding: "26px 36px 48px", display: "flex", flexDirection: "column", gap: 24 }}>
      <h1 className="serif" style={{ margin: 0, fontSize: 34, fontWeight: 600 }}>
        Repos
      </h1>
      <section>
        <div className="gh">
          <h2 className="h2">Add an existing repo</h2>
        </div>
        <AddRepo onAdded={reload} />
      </section>
      {error && <div className="s-bell">{error}</div>}
      {upkeep.error && <div className="s-bell">{upkeep.error}</div>}
      {data && (
        <section>
          <div className="gh">
            <h2 className="h2">Registered</h2>
            <span className="n">{data.length}</span>
          </div>
          {data.length === 0 && <div className="empty">No repos yet. Add one above, or ask the watch for a prototype in a new repo.</div>}
          {data.map((v) => {
            const s = repoStatus(v);
            return (
              <Row
                key={v.repo.id}
                id={`repo-${v.repo.id}`}
                highlight={hash === v.repo.id}
                seq={<Link to={`/r/${v.repo.id}`}>{v.repo.id}</Link>}
                goal={
                  <span className="mono" style={{ fontSize: 14, overflowWrap: "anywhere" }}>
                    {v.repo.url}
                  </span>
                }
                status={s.text}
                tone={s.tone}
                facts={
                  <>
                    <span>
                      {v.repo.defaultBranch}
                      {v.trunk ? ` at ${sha(v.trunk)}` : ""}
                    </span>
                    <span className={v.route.confirmed ? undefined : "s-bell"}>
                      {v.route.text}
                      {v.route.confirmed ? "" : `: choose with yagura repo set ${v.repo.id} --forge gh|glab or --land push`}
                    </span>
                    <span className="mono" style={{ overflowWrap: "anywhere" }} title="yagura's bare clone, which only yagura writes">
                      {v.location}
                    </span>
                    <span>{v.landedCount} landed</span>
                    <Link to={`/r/${v.repo.id}`}>Browse the code</Link>
                    {v.lastLanded && (
                      <span>
                        last {sha(v.lastLanded.sha)} ·{" "}
                        <Link to={`/p/${v.lastLanded.projectId}/u/${v.lastLanded.seq}`}>
                          {projectName(v.lastLanded.projectId)} U{v.lastLanded.seq}
                        </Link>{" "}
                        · {clock(v.lastLanded.at)}
                      </span>
                    )}
                    {v.projects.length ? (
                      <span>
                        {v.projects.map((p, i) => (
                          <span key={p.id}>
                            {i ? ", " : ""}
                            <Link to={`/p/${p.id}`}>{projectName(p.id)}</Link>
                            {p.state === "closed" ? " (closed)" : ""}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span>no projects</span>
                    )}
                  </>
                }
                actions={
                  <>
                    <button
                      className="btn"
                      type="button"
                      title="Check this repo's verification guide against the app"
                      disabled={upkeep.busy}
                      onClick={() =>
                        void upkeep.run(async () => {
                          const a = await api<UpkeepAnswer>(`/api/repos/${v.repo.id}/upkeep`, { body: {} });
                          setUpkeepSaid({ repo: v.repo.id, ...upkeepMessage({ ...a, project: a.project && projectName(a.project) }) });
                        })
                      }
                    >
                      Run upkeep
                    </button>
                    <button
                      className="btn"
                      type="button"
                      aria-expanded={settings === v.repo.id}
                      onClick={() => setSettings(settings === v.repo.id ? null : v.repo.id)}
                    >
                      {settings === v.repo.id ? "Hide settings" : "Settings"}
                    </button>
                  </>
                }
                below={
                  settings === v.repo.id ? (
                    <>
                      <RepoOptions key={`${v.repo.url}${v.repo.forge}`} repo={v.repo} onSaved={reload} />
                      <ScopedSettings scope="repo" id={v.repo.id} />
                    </>
                  ) : null
                }
                extra={
                  <>
                    <GuideNotice repoId={v.repo.id} projects={v.projects.filter((p) => p.state === "active").map((p) => p.id)} />
                    {upkeepSaid?.repo === v.repo.id && (
                      <div className={`s-${upkeepSaid.tone}`} style={{ fontSize: 13.5 }}>
                        {upkeepSaid.text}
                      </div>
                    )}
                    {v.landingQueue.length > 0 && (
                      <div className="s-lamp" style={{ fontSize: 13.5 }}>
                        {plural(v.landingQueue.length, "verified unit")} waiting to land:{" "}
                        {v.landingQueue.map((u, i) => (
                          <span key={`${u.projectId}-${u.seq}`}>
                            {i ? ", " : ""}
                            <Link to={`/p/${u.projectId}/u/${u.seq}`}>
                              {projectName(u.projectId)} U{u.seq}
                            </Link>
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                }
              />
            );
          })}
        </section>
      )}
    </main>
  );
}
