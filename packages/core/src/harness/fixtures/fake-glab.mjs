#!/usr/bin/env node
// A stand-in for the glab CLI over a local bare repo (FAKE_GLAB_ORIGIN), with merge requests and pipelines kept in
// FAKE_GLAB_STATE. It answers in GitLab's own shapes: `mr` commands print merge request JSON, and `glab api` serves
// the REST v4 paths yagura uses. Tests steer it by editing the state file.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const statePath = process.env.FAKE_GLAB_STATE;
const origin = process.env.FAKE_GLAB_ORIGIN;
// Calls run in parallel like a real forge's API, so each one holds the state file's lock from its read to its last write.
const lock = `${statePath}.lock`;
for (let i = 0; ; i++) {
  try {
    mkdirSync(lock);
    break;
  } catch {
    if (i > 2000) throw new Error(`fake forge state ${lock} stayed locked`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
process.on("exit", () => rmSync(lock, { recursive: true, force: true }));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(1));
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { mrs: [], pipelines: [], calls: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const git = (...args) => execFileSync("git", ["--git-dir", origin, ...args], { encoding: "utf8" }).trim();
const [, , group, ...rest] = process.argv;
const flag = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  state.calls.push([group, ...rest.filter((a) => !a.includes("\n"))].join(" "));
  if (!process.env.GITLAB_HOST) fail("GITLAB_HOST is not set");
  // yagura talks to GitLab through glab api only, since glab's own mr flags differ between glab versions.
  if (group !== "api") fail(`unknown command "${group}" for "glab": this fake serves glab api only`);
  api();
});

const DRAFT = /^\s*(\[draft\]|\(draft\)|draft:|draft)\s*/i;

// GET projects/:id/merge_requests/:iid, in GitLab's shape.
function view(m) {
  const sha = m.state === "opened" || m.state === "locked" ? git("rev-parse", `refs/heads/${m.source_branch}`) : m.sha;
  let status = m.detailed_merge_status;
  if (!status) {
    try {
      git("merge-base", "--is-ancestor", `refs/heads/${m.target_branch}`, sha);
      status = "mergeable";
    } catch {
      status = "need_rebase";
    }
  }
  const pipeline = [...state.pipelines].reverse().find((p) => p.sha === sha);
  return {
    iid: m.iid,
    title: m.title,
    state: m.state,
    draft: DRAFT.test(m.title),
    detailed_merge_status: status,
    has_conflicts: status === "conflict",
    sha,
    merge_commit_sha: m.merge_commit_sha ?? null,
    squash_commit_sha: null,
    head_pipeline: pipeline ? { id: pipeline.id, status: pipeline.status } : null,
    web_url: m.web_url,
  };
}

function merge(m, body) {
  if (body.merge_when_pipeline_succeeds || body.auto_merge) fail("yagura must not leave GitLab to merge on its own");
  if (DRAFT.test(m.title)) fail("glab: 405 Method Not Allowed: a draft merge request cannot be merged");
  if (m.state !== "opened") fail(`glab: 405 Method Not Allowed: the merge request is ${m.state}`);
  if (m.detailed_merge_status && m.detailed_merge_status !== "mergeable")
    fail(`glab: 405 Method Not Allowed: Branch cannot be merged (${m.detailed_merge_status})`);
  const sha = git("rev-parse", `refs/heads/${m.source_branch}`);
  if (body.sha !== sha) fail("glab: 409 Conflict: SHA does not match HEAD of source branch");
  // A merge commit whose first parent is the target, as a GitLab project with the default merge method makes.
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "GitLab",
    GIT_AUTHOR_EMAIL: "gitlab@example.com",
    GIT_COMMITTER_NAME: "GitLab",
    GIT_COMMITTER_EMAIL: "gitlab@example.com",
  };
  const tree = execFileSync("git", ["--git-dir", origin, "merge-tree", "--write-tree", `refs/heads/${m.target_branch}`, sha], { encoding: "utf8" }).split(
    "\n",
  )[0];
  const message = body.merge_commit_message ?? `Merge branch '${m.source_branch}' into '${m.target_branch}'`;
  const merged = execFileSync("git", ["--git-dir", origin, "commit-tree", tree, "-p", `refs/heads/${m.target_branch}`, "-p", sha, "-m", message], {
    encoding: "utf8",
    env,
  }).trim();
  git("update-ref", `refs/heads/${m.target_branch}`, merged);
  Object.assign(m, { state: "merged", merge_commit_sha: merged, sha });
  return out(view(m));
}

function api() {
  const method = (flag("--method") ?? "GET").toUpperCase();
  if (flag("--hostname")) fail("Error parsing --hostname: invalid hostname.");
  if (!process.env.GITLAB_HOST) fail("GITLAB_HOST is not set");
  const skip = new Set(["--hostname", "--method", "--input", "--header"]);
  const path = rest.find((a, i) => !a.startsWith("--") && !skip.has(rest[i - 1]));
  const body = rest.includes("--input") ? JSON.parse(stdin) : null;
  const [route, query = ""] = path.split("?");
  const parts = route.split("/").map(decodeURIComponent);
  // projects/<path>/...
  const mrAt = parts.indexOf("merge_requests");
  if (mrAt > 0 && parts.length === mrAt + 1 && method === "GET") {
    const q = new URLSearchParams(query);
    return out(state.mrs.filter((m) => m.source_branch === q.get("source_branch") && (!q.get("state") || m.state === q.get("state"))).map((m) => view(m)));
  }
  if (mrAt > 0 && parts.length === mrAt + 1 && method === "POST") {
    const iid = state.mrs.length + 1;
    const web_url = `https://${process.env.GITLAB_HOST}/${parts[mrAt - 1]}/-/merge_requests/${iid}`;
    state.mrs.push({
      iid,
      web_url,
      source_branch: body.source_branch,
      target_branch: body.target_branch,
      title: body.title,
      description: body.description,
      state: "opened",
      discussions: [],
    });
    return out(view(state.mrs.at(-1)));
  }
  if (mrAt > 0) {
    const m = state.mrs.find((x) => x.iid === Number(parts[mrAt + 1]));
    if (!m) fail(`404 merge request ${parts[mrAt + 1]}`);
    const tail = parts.slice(mrAt + 2);
    if (!tail.length && method === "GET") return out(view(m));
    if (!tail.length && method === "PUT") {
      if (body.title !== undefined) m.title = body.title;
      if (body.description !== undefined) m.description = body.description;
      if (body.state_event === "close") Object.assign(m, { state: "closed", sha: git("rev-parse", `refs/heads/${m.source_branch}`) });
      return out(view(m));
    }
    if (tail[0] === "merge" && method === "PUT") return merge(m, body);
    if (tail[0] === "discussions" && tail.length === 1 && method === "GET") return out(m.discussions);
    if (tail[0] === "notes" && method === "POST") {
      const note = { id: Date.now(), body: body.body, system: false, author: { username: "yagura-bot" } };
      m.discussions.push({ id: `d${m.discussions.length + 1}`, individual_note: true, notes: [note] });
      return out(note);
    }
    if (tail[0] === "discussions" && tail[2] === "notes" && method === "POST") {
      const d = m.discussions.find((x) => x.id === tail[1]);
      if (!d) fail(`404 discussion ${tail[1]}`);
      if (process.env.FAKE_GLAB_REPLY_FAIL === "before") fail("glab: 502 Bad Gateway");
      // FAKE_GLAB_USER: who is replying, for a test that replies as someone other than yagura.
      const author = { username: process.env.FAKE_GLAB_USER ?? "yagura-bot" };
      const note = { id: (state.lastNote = (state.lastNote ?? 1000) + 1), body: body.body, system: false, author, resolvable: true, resolved: false };
      d.notes.push(note);
      // The first reply turns a single note into a thread: same discussion id, and every note in it can be resolved.
      if (d.individual_note) {
        d.individual_note = false;
        for (const n of d.notes) Object.assign(n, { resolvable: true, resolved: n.resolved ?? false });
      }
      if (process.env.FAKE_GLAB_REPLY_FAIL === "after") fail("glab: 502 Bad Gateway");
      return out(note);
    }
  }
  const at = (name) => parts.indexOf(name);
  if (at("pipelines") > 0 && parts.length === at("pipelines") + 1) {
    const sha = new URLSearchParams(query).get("sha");
    return out(
      state.pipelines
        .filter((p) => p.sha === sha)
        .sort((a, b) => b.id - a.id)
        .map(({ id, sha: s, status }) => ({ id, sha: s, status })),
    );
  }
  if (at("pipelines") > 0 && parts[at("pipelines") + 2] === "jobs") {
    const p = state.pipelines.find((x) => x.id === Number(parts[at("pipelines") + 1]));
    if (!p) fail("404 pipeline");
    return out(p.jobs.filter((j) => j.status === "failed").map(({ id, name, status }) => ({ id, name, status })));
  }
  if (at("jobs") > 0) {
    const job = state.pipelines.flatMap((p) => p.jobs).find((j) => j.id === Number(parts[at("jobs") + 1]));
    if (!job) fail("404 job");
    if (parts[at("jobs") + 2] === "trace") return console.log(job.trace ?? "");
    if (parts[at("jobs") + 2] === "retry" && method === "POST") {
      job.retries = (job.retries ?? 0) + 1;
      return out({ id: job.id + 1000, name: job.name, status: "pending" });
    }
  }
  fail(`404 ${method} ${path}`);
}

function out(v) {
  save();
  console.log(JSON.stringify(v));
}

function fail(message) {
  save();
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
