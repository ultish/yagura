import type { Bootstrap } from "./config.js";
import type { RepoId } from "./domain.js";
import { ensureMirror, git, resolveRef } from "./git.js";
import { layout } from "./paths.js";
import { getRepo, openRequestUnits, recordEvent, setRepoUrl, type Db } from "./store.js";

export type RemoteState = "empty" | "same" | "behind" | "ahead" | "diverged" | "unreachable";

export interface MovePlan {
  from: string;
  to: string;
  branch: string;
  remote: RemoteState;
  // Commits the new address lacks on the default branch, which moving would copy there.
  commits: number;
  branches: number;
  blockers: string[];
}

const MOVED = "refs/yagura-move";

async function reachable(url: string): Promise<{ heads: Map<string, string> } | { error: string }> {
  try {
    const out = await git(["ls-remote", "--heads", url]);
    const heads = new Map<string, string>();
    for (const line of out.split("\n").filter(Boolean)) {
      const [sha, ref] = line.split(/\s+/);
      if (sha && ref) heads.set(ref.replace(/^refs\/heads\//, ""), sha);
    }
    return { heads };
  } catch (e) {
    const detail =
      String((e as { stderr?: string }).stderr ?? e)
        .trim()
        .split("\n")
        .at(-1) ?? "";
    return { error: `cannot read ${url}: ${detail}` };
  }
}

function busyUnits(db: Db, repoId: RepoId): string[] {
  const rows = db.prepare("SELECT project_id, seq FROM units WHERE repo_id = ? AND state IN ('building', 'judging') ORDER BY id").all(repoId) as {
    project_id: string;
    seq: number;
  }[];
  return rows.map((u) => `${u.project_id} U${u.seq}`);
}

// Looks at the new address and says what moving would do, without changing anything there or here.
export async function planUpstreamMove(db: Db, boot: Bootstrap, repoId: RepoId, toUrl: string): Promise<MovePlan> {
  const repo = getRepo(db, repoId);
  const to = toUrl.trim();
  const plan: MovePlan = { from: repo.url, to, branch: repo.defaultBranch, remote: "empty", commits: 0, branches: 0, blockers: [] };
  if (!to) return { ...plan, blockers: ["the address cannot be empty"] };
  if (to === repo.url) return { ...plan, remote: "same" };

  const busy = busyUnits(db, repoId);
  if (busy.length)
    plan.blockers.push(
      `${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} being built or judged here; wait until ${busy.length === 1 ? "it is" : "they are"} done`,
    );
  const open = openRequestUnits(db, repoId);
  if (open.length)
    plan.blockers.push(`${open.map((u) => `${u.projectId} U${u.seq}`).join(", ")} still ${open.length === 1 ? "has" : "have"} an open pull request here`);

  const mirror = layout(boot).mirror(repoId);
  await ensureMirror(repo.url, mirror).catch((e: unknown) => {
    plan.blockers.push(`cannot read the current address ${repo.url}: ${e instanceof Error ? e.message : String(e)}`);
  });
  const theirs = await reachable(to);
  if ("error" in theirs) {
    plan.remote = "unreachable";
    plan.blockers.push(theirs.error);
    return plan;
  }
  if (plan.blockers.length) return plan;

  const ours = await resolveRef(mirror, `refs/remotes/origin/${repo.defaultBranch}`);
  const there = theirs.heads.get(repo.defaultBranch);
  if (!there) {
    plan.remote = "empty";
    if (theirs.heads.size)
      plan.blockers.push(`${to} has branches (${[...theirs.heads.keys()].join(", ")}) but none named ${repo.defaultBranch}; use an empty repo`);
  } else if (there === ours) {
    plan.remote = "same";
  } else {
    await git(["fetch", "--quiet", "--no-tags", to, `+refs/heads/${repo.defaultBranch}:${MOVED}/${repo.defaultBranch}`], { gitDir: mirror }).catch(
      (e: unknown) => {
        plan.blockers.push(`cannot fetch ${to}: ${String((e as { stderr?: string }).stderr ?? e).trim()}`);
      },
    );
    const isAncestor = (a: string, b: string) =>
      git(["merge-base", "--is-ancestor", a, b], { gitDir: mirror }).then(
        () => true,
        () => false,
      );
    if (await isAncestor(there, ours)) plan.remote = "behind";
    else if (await isAncestor(ours, there)) plan.remote = "ahead";
    else {
      plan.remote = "diverged";
      plan.blockers.push(
        `${to} already has a ${repo.defaultBranch} with history this repo does not (a README or licence added when it was created does this); create it empty, or remove that commit`,
      );
    }
    await git(["update-ref", "-d", `${MOVED}/${repo.defaultBranch}`], { gitDir: mirror }).catch(() => {});
  }
  if (plan.remote === "empty" || plan.remote === "behind") {
    plan.commits = Number(await git(["rev-list", "--count", plan.remote === "behind" ? `${there}..${ours}` : ours], { gitDir: mirror }));
  }
  plan.branches = (await git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], { gitDir: mirror }))
    .split("\n")
    .filter((r) => r && !r.endsWith("/HEAD")).length;
  return plan;
}

// Copies every branch and tag to the new address, checks that its default branch now matches, and only then points the repo there.
export async function moveUpstream(db: Db, boot: Bootstrap, repoId: RepoId, toUrl: string): Promise<MovePlan> {
  const plan = await planUpstreamMove(db, boot, repoId, toUrl);
  if (plan.blockers.length) throw new RepoMoveBlocked(plan);
  if (plan.from === plan.to) return plan;
  const repo = getRepo(db, repoId);
  const mirror = layout(boot).mirror(repoId);
  const ours = await resolveRef(mirror, `refs/remotes/origin/${repo.defaultBranch}`);
  if (plan.remote !== "same" && plan.remote !== "ahead") {
    await git(["push", "--quiet", plan.to, "refs/remotes/origin/*:refs/heads/*", "refs/tags/*:refs/tags/*"], { gitDir: mirror });
  }
  const check = await reachable(plan.to);
  if ("error" in check) throw new Error(check.error);
  const landed = check.heads.get(repo.defaultBranch);
  if (landed !== ours && plan.remote !== "ahead")
    throw new Error(`${plan.to} has ${repo.defaultBranch} at ${landed ?? "nothing"} after the copy, not ${ours}; the address was not changed`);
  setRepoUrl(db, repoId, plan.to);
  await ensureMirror(plan.to, mirror);
  recordEvent(db, "repo.moved", {}, { repo: repoId, from: plan.from, to: plan.to, commits: plan.commits, branches: plan.branches });
  return plan;
}

export class RepoMoveBlocked extends Error {
  constructor(readonly plan: MovePlan) {
    super(plan.blockers.join("; "));
  }
}
