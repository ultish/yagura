import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { ProjectId, RepoId, Sha, Unit } from "./domain.js";
import { commitAll, git } from "./git.js";
import { addDeveloperNote, notesForBrief } from "./notes.js";
import { layout } from "./paths.js";
import { putRecord } from "./records.js";
import { forgeFor, getMergeRequest, saveMergeRequest } from "./forge.js";
import { approvalsOf } from "./audit.js";
import { cancelAutoMerge, enableAutoMerge } from "./automerge.js";
import { checkReady, recheckClosed } from "./merge.js";
import { unitStory } from "./story.js";
import {
  addProject,
  addRepo,
  addUnit,
  answerGate,
  createAttempt,
  getUnit,
  listGates,
  openStore,
  recordEvent,
  getRepo,
  setApprovedSha,
  setMergePolicy,
  setProjectState,
  setRepoForge,
  setUnitBranch,
  transitionUnit,
  type Db,
} from "./store.js";

const project = "p" as ProjectId;
let root: string;
let origin: string;
let seed: string;
let db: Db;
let ctx: RunContext;
let ghState: string;
const who = { name: "t", email: "t@t" };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yagura-merge-"));
  seed = join(root, "seed");
  mkdirSync(seed);
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", who);
  origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  await git(["remote", "add", "origin", origin], { cwd: seed });
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: {}, cli: [] };
  addRepo(db, { id: "r", url: origin, defaultBranch: "main" });
  setRepoForge(db, "r" as RepoId, "gh", true);
  setSetting(db, "repo", "r", "forge.repo", "ultish/r");
  setSetting(db, "global", "", "forge.gh_bin", fileURLToPath(new URL("./harness/fixtures/fake-gh.mjs", import.meta.url)));
  ghState = join(root, "gh.json");
  process.env.FAKE_GH_ORIGIN = origin;
  process.env.FAKE_GH_STATE = ghState;
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
  setProjectState(db, project, "active");
});

afterEach(() => {
  delete process.env.FAKE_GH_ORIGIN;
  delete process.env.FAKE_GH_STATE;
});

// A ready unit whose branch holds one worker commit: an empty one, or one that adds a file.
async function readyUnit(change: boolean): Promise<Unit> {
  const unit = addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
  const branch = `yagura/p/u${unit.seq}`;
  await git(["checkout", "--quiet", "-b", branch, "main"], { cwd: seed });
  if (change) writeFileSync(join(seed, "added.txt"), "work\n");
  await git(["add", "-A"], { cwd: seed });
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "work"], { cwd: seed });
  await git(["push", "--quiet", "origin", branch], { cwd: seed });
  await git(["checkout", "--quiet", "main"], { cwd: seed });
  setUnitBranch(db, unit.id, branch);
  for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, unit.id, to);
  setApprovedSha(db, unit.id, await git(["rev-parse", branch], { cwd: seed }));
  return getUnit(db, unit.id);
}

const mainSha = () => git(["rev-parse", "refs/heads/main"], { gitDir: origin });
const forgeCalls = () => (existsSync(ghState) ? (JSON.parse(readFileSync(ghState, "utf8")) as { calls: string[] }).calls : []);
const landGate = (unit: Unit) => listGates(db, project).filter((g) => g.unitId === unit.id && g.kind === "land")[0]!;

describe("a ready unit whose branch has no changes against its base", () => {
  it("asks to accept it, not merge it, and accepting finishes the unit with no commit on the base and no forge call", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(false);
    const before = await mainSha();

    expect(await checkReady(ctx, unit.id)).toBeNull();
    const gate = landGate(unit);
    expect(gate.question).toBe(
      `U${unit.seq} is approved at ${unit.approvedSha!.slice(0, 10)} but made no code changes against main, and has no pull/merge request. Accept it as done?`,
    );
    expect(gate.options).toEqual(["accept", "hold"]);
    expect(unitStory(db, ctx.boot, getUnit(db, unit.id)).now.headline).toBe("Approved with no code changes. Waits for you to accept it.");

    answerGate(db, gate.id, "accept");
    await checkReady(ctx, unit.id);
    const done = getUnit(db, unit.id);
    expect(done.state).toBe("merged");
    expect(done.mergedSha).toBeNull();
    expect(unitStory(db, ctx.boot, done).now.headline).toBe("Accepted with no code changes; nothing was merged into main.");
    expect(await mainSha()).toBe(before);
    expect(forgeCalls()).toEqual([]);
  });

  it("finishes under the auto-merge policy without an empty merge commit on the base", async () => {
    setMergePolicy(db, project, "auto");
    const unit = await readyUnit(false);
    const before = await mainSha();

    await checkReady(ctx, unit.id);
    expect(getUnit(db, unit.id).state).toBe("merged");
    expect(listGates(db, project)).toEqual([]);
    expect(await mainSha()).toBe(before);
    expect(forgeCalls()).toEqual([]);
  });
});

describe("a ready unit with changes", () => {
  it("still asks to merge it, and merging puts a merge commit of its head on the base", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    const before = await mainSha();

    await checkReady(ctx, unit.id);
    const gate = landGate(unit);
    expect(gate.question).toBe(`U${unit.seq} is approved and passes CI at ${unit.approvedSha!.slice(0, 10)}. Merge it into main?`);
    expect(gate.options).toEqual(["land", "hold"]);

    answerGate(db, gate.id, "land");
    await checkReady(ctx, unit.id);
    const done = getUnit(db, unit.id);
    expect(done.state).toBe("merged");
    expect(await mainSha()).toBe(done.mergedSha);
    expect((await git(["log", "-1", "--format=%P", done.mergedSha!], { gitDir: origin })).split(" ")).toEqual([before, unit.approvedSha]);
  });
});

describe("a ready unit whose base moved after its merge gate opened", () => {
  it("leaves one open merge gate, for the head the base merge made, not the stale one beside it", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    await checkReady(ctx, unit.id);
    const first = unit.approvedSha!;

    writeFileSync(join(seed, "other.txt"), "other\n");
    await git(["add", "-A"], { cwd: seed });
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base moves"], { cwd: seed });
    await git(["push", "--quiet", "origin", "main"], { cwd: seed });
    await checkReady(ctx, unit.id);
    await checkReady(ctx, unit.id);

    const second = getUnit(db, unit.id).approvedSha!;
    expect(second).not.toBe(first);
    const gates = listGates(db, project).filter((g) => g.unitId === unit.id && g.kind === "land");
    expect(gates.filter((g) => g.state === "open").map((g) => g.question.includes(second.slice(0, 10)))).toEqual([true]);
    expect(gates.find((g) => g.question.includes(first.slice(0, 10)))!.state).toBe("cancelled");
  });
});

describe("a ready unit with a developer's note its approving judge never had", () => {
  async function approvedBy(unit: Unit) {
    const judge = createAttempt(db, unit.id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'judge', state = 'handed_off' WHERE id = ?").run(judge.id);
    return judge.id;
  }

  it("is not merged under auto-merge until a judge that had the note approves it", async () => {
    setMergePolicy(db, project, "auto");
    const unit = await readyUnit(true);
    const judge = await approvedBy(unit);
    notesForBrief(db, unit.id, judge);
    addDeveloperNote(db, getUnit(db, unit.id), "the command is `pnpm run codegen`", () => true);
    const before = await mainSha();

    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("ready");
    expect(await mainSha()).toBe(before);

    notesForBrief(db, unit.id, await approvedBy(unit));
    expect(await checkReady(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    expect(getUnit(db, unit.id).state).toBe("merged");
    expect(await mainSha()).not.toBe(before);
  });

  it("is not merged on a note saved while the judge ran, even though the judge approved", async () => {
    setMergePolicy(db, project, "auto");
    const unit = await readyUnit(true);
    notesForBrief(db, unit.id, await approvedBy(unit));
    db.prepare("INSERT INTO developer_notes (unit_id, body, route, created_at) VALUES (?, 'late', 'saved', '2026-01-01T00:00:00.000Z')").run(unit.id);
    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("ready");
  });
});

describe("a ready unit on GitLab", () => {
  let glState: string;
  const edit = (f: (s: { mrs: Record<string, unknown>[] }) => void) => {
    const s = JSON.parse(readFileSync(glState, "utf8"));
    f(s);
    writeFileSync(glState, JSON.stringify(s));
  };

  async function readyOnGitlab(): Promise<Unit> {
    const unit = await readyUnit(true);
    const forge = forgeFor(db, getRepo(db, "r" as RepoId))!;
    const pr = await forge.openDraft({ branch: unit.branch!, base: "main", title: "t", body: "b" });
    await forge.markReady(pr.number);
    saveMergeRequest(db, {
      unitId: unit.id,
      forge: "glab",
      forgeRepo: "gitlab.example.com/team/r",
      number: pr.number,
      url: pr.url,
      branch: unit.branch!,
      headSha: unit.approvedSha!,
      baseSha: (await mainSha()) as Sha,
    });
    return unit;
  }

  beforeEach(() => {
    glState = join(root, "gl.json");
    process.env.FAKE_GLAB_ORIGIN = origin;
    process.env.FAKE_GLAB_STATE = glState;
    process.env.GITLAB_HOST = "gitlab.example.com";
    setRepoForge(db, "r" as RepoId, "glab", true);
    setSetting(db, "repo", "r", "forge.repo", "gitlab.example.com/team/r");
    setSetting(db, "global", "", "forge.glab_bin", fileURLToPath(new URL("./harness/fixtures/fake-glab.mjs", import.meta.url)));
    setMergePolicy(db, project, "auto");
  });
  afterEach(() => {
    delete process.env.FAKE_GLAB_ORIGIN;
    delete process.env.FAKE_GLAB_STATE;
    delete process.env.GITLAB_HOST;
  });

  it("is not dropped or stuck while GitLab reports its merge as locked, and merges once GitLab says merged", async () => {
    const unit = await readyOnGitlab();
    edit((s) => (s.mrs[0]!.state = "locked"));
    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("ready");
    expect(getMergeRequest(db, unit.id)!.state).toBe("open");

    edit((s) => Object.assign(s.mrs[0]!, { state: "merged", merge_commit_sha: "c".repeat(40), sha: unit.approvedSha }));
    expect(await checkReady(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    expect(getUnit(db, unit.id)).toMatchObject({ state: "merged", mergedSha: "c".repeat(40) });
  });

  it("records a merge request seen closed, and ends the unit merged when GitLab later reports it merged", async () => {
    const unit = await readyOnGitlab();
    edit((s) => Object.assign(s.mrs[0]!, { state: "closed", sha: unit.approvedSha }));
    await checkReady(ctx, unit.id);
    expect(getUnit(db, unit.id).state).toBe("stuck");
    expect(getMergeRequest(db, unit.id)!.state).toBe("closed");

    expect(await recheckClosed(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("stuck");

    edit((s) => Object.assign(s.mrs[0]!, { state: "merged", merge_commit_sha: "d".repeat(40) }));
    expect(await recheckClosed(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    expect(getUnit(db, unit.id)).toMatchObject({ state: "merged", mergedSha: "d".repeat(40) });
    expect(getMergeRequest(db, unit.id)!.state).toBe("merged");
  });

  it("leaves a merge request that is still closed alone, and one that never was closed", async () => {
    const unit = await readyOnGitlab();
    expect(await recheckClosed(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("ready");
  });

  it.each([
    ["discussions_not_resolved", "open discussion threads"],
    ["not_approved", "approvals"],
    ["ci_still_running", "pipeline is still running"],
  ])("shows why GitLab blocks the merge (%s) on the unit page and records the refusal", async (detailed, words) => {
    const unit = await readyOnGitlab();
    edit((s) => (s.mrs[0]!.detailed_merge_status = detailed));
    expect(await checkReady(ctx, unit.id)).toBeNull();

    expect(getUnit(db, unit.id).state).toBe("ready");
    const story = unitStory(db, ctx.boot, getUnit(db, unit.id));
    expect(story.pr!.blocker).toContain(words);
    const refused = db.prepare("SELECT data_json FROM events WHERE unit_id = ? AND type = 'merge.refused'").all(unit.id) as { data_json: string }[];
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.data_json).reason).toContain(words);

    await checkReady(ctx, unit.id);
    expect(db.prepare("SELECT 1 FROM events WHERE unit_id = ? AND type = 'merge.refused'").all(unit.id)).toHaveLength(1);
  });
});

describe("auto-merge on one unit", () => {
  async function withPullRequest(unit: Unit) {
    const forge = forgeFor(db, getRepo(db, "r" as RepoId))!;
    const pr = await forge.openDraft({ branch: unit.branch!, base: "main", title: "t", body: "b" });
    await forge.markReady(pr.number);
    saveMergeRequest(db, {
      unitId: unit.id,
      forge: "gh",
      forgeRepo: "ultish/r",
      number: pr.number,
      url: pr.url,
      branch: unit.branch!,
      headSha: unit.approvedSha!,
      baseSha: (await mainSha()) as Sha,
    });
  }
  const editGh = (f: (s: { prs: Record<string, unknown>[] }) => void) => {
    const s = JSON.parse(readFileSync(ghState, "utf8"));
    f(s);
    writeFileSync(ghState, JSON.stringify(s));
  };
  const lastCommentEvent = () => (db.prepare("SELECT MAX(id) AS id FROM events WHERE type = 'pr.comment'").get() as { id: number }).id;
  function leadHandledComments(unit: Unit) {
    const lead = createAttempt(db, unit.id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'lead', state = 'handed_off' WHERE id = ?").run(lead.id);
    recordEvent(db, "lead.woken", { projectId: project, unitId: unit.id, attemptId: lead.id }, { trigger: "comment", through: lastCommentEvent() });
  }

  it("merges a unit waiting at the merge gate with no answer to the gate, and the audit says the developer allowed it", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    await checkReady(ctx, unit.id);
    expect(landGate(unit).state).toBe("open");

    enableAutoMerge(db, unit.id);
    expect(getUnit(db, unit.id).autoMergeAt).not.toBeNull();
    expect(await checkReady(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    const done = getUnit(db, unit.id);
    expect(done.state).toBe("merged");
    expect(await mainSha()).toBe(done.mergedSha);
    expect(landGate(unit).state).toBe("cancelled");
    expect(approvalsOf(db, done).approvedBy).toMatch(/auto-merge enabled by the developer at \d{4}-/);
  });

  it("cancelling leaves the unit at the merge gate: nothing merges and the gate still waits for an answer", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    await checkReady(ctx, unit.id);
    const before = await mainSha();

    enableAutoMerge(db, unit.id);
    cancelAutoMerge(db, unit.id);
    expect(getUnit(db, unit.id).autoMergeAt).toBeNull();
    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).state).toBe("ready");
    expect(landGate(unit).state).toBe("open");
    expect(await mainSha()).toBe(before);
    expect(approvalsOf(db, getUnit(db, unit.id)).approvedBy).toBeNull();
  });

  it("refuses under the auto-merge policy and for a unit that is not ready", async () => {
    setMergePolicy(db, project, "auto");
    const unit = await readyUnit(true);
    expect(() => enableAutoMerge(db, unit.id)).toThrow(/auto-merge policy/);
    setMergePolicy(db, project, "human");
    transitionUnit(db, unit.id, "judging");
    expect(() => enableAutoMerge(db, unit.id)).toThrow(/ready/);
  });

  it("waits while a review thread is open and says so, then merges once it is resolved", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    await withPullRequest(unit);
    enableAutoMerge(db, unit.id);
    editGh((s) => (s.prs[0]!.threads = [{ id: "T1", isResolved: false, path: "a.ts", line: 3, comments: [{ author: { login: "rev" }, body: "why?" }] }]));
    const before = await mainSha();

    expect(await checkReady(ctx, unit.id)).toBeNull();
    leadHandledComments(getUnit(db, unit.id));
    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(await mainSha()).toBe(before);
    expect(getUnit(db, unit.id).autoMergeWaiting).toBe("1 review thread is still open");
    expect(unitStory(db, ctx.boot, getUnit(db, unit.id)).autoMerge?.waiting).toBe("1 review thread is still open");

    editGh((s) => (s.prs[0]!.threads = []));
    expect(await checkReady(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    expect(getUnit(db, unit.id).state).toBe("merged");
  });

  it("holds a new commit for judging, stays enabled, and merges once the new head is approved", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    enableAutoMerge(db, unit.id);
    const before = await mainSha();
    await git(["checkout", "--quiet", unit.branch!], { cwd: seed });
    writeFileSync(join(seed, "more.txt"), "more\n");
    await git(["add", "-A"], { cwd: seed });
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "more"], { cwd: seed });
    await git(["push", "--quiet", "origin", unit.branch!], { cwd: seed });
    const head = await git(["rev-parse", "HEAD"], { cwd: seed });
    await git(["checkout", "--quiet", "main"], { cwd: seed });

    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id)).toMatchObject({ state: "judging" });
    expect(getUnit(db, unit.id).autoMergeAt).not.toBeNull();
    expect(await mainSha()).toBe(before);

    transitionUnit(db, unit.id, "ready");
    setApprovedSha(db, unit.id, head as Sha);
    expect(await checkReady(ctx, unit.id)).toEqual({ repoId: "r", base: "main" });
    expect(getUnit(db, unit.id).state).toBe("merged");
  });

  it("holds the merge for a new review comment until the unit lead has answered it", async () => {
    setMergePolicy(db, project, "human");
    const unit = await readyUnit(true);
    await withPullRequest(unit);
    enableAutoMerge(db, unit.id);
    editGh((s) => (s.prs[0]!.threads = [{ id: "T1", isResolved: false, path: null, line: null, comments: [{ author: { login: "rev" }, body: "wait" }] }]));

    expect(await checkReady(ctx, unit.id)).toBeNull();
    expect(getUnit(db, unit.id).autoMergeWaiting).toBe("a new review comment waits for the unit lead");
    expect(getUnit(db, unit.id).state).toBe("ready");
  });
});

const landedMessage = (sha: string) => git(["log", "-1", "--format=%B", sha], { gitDir: origin });

function workerSaid(unit: Unit, changelog?: string) {
  const a = createAttempt(db, unit.id, "claude", null);
  db.prepare("UPDATE attempts SET role = 'worker', state = 'handed_off' WHERE id = ?").run(a.id);
  putRecord(db, a.id, "handoff", "", { status: "done", reason: null, did: [], evidence: [], decisions: [], notes: [], followUps: [], changelog } as never);
}

describe("the Changelog trailer on the commit that lands", () => {
  async function onGithub(unit: Unit) {
    const forge = forgeFor(db, getRepo(db, "r" as RepoId))!;
    const pr = await forge.openDraft({ branch: unit.branch!, base: "main", title: "t", body: "b" });
    await forge.markReady(pr.number);
    saveMergeRequest(db, {
      unitId: unit.id,
      forge: "gh",
      forgeRepo: "ultish/r",
      number: pr.number,
      url: pr.url,
      branch: unit.branch!,
      headSha: unit.approvedSha!,
      baseSha: (await mainSha()) as Sha,
    });
  }

  beforeEach(() => setMergePolicy(db, project, "auto"));

  it("ends a push to the default branch with the category the worker chose", async () => {
    setSetting(db, "global", "", "landing.changelog_trailer", true);
    const unit = await readyUnit(true);
    workerSaid(unit, "security");
    await checkReady(ctx, unit.id);
    const text = (await landedMessage(await mainSha())).trimEnd();
    expect(text.split("\n").at(-1)).toBe("Changelog: security");
    expect(text).toMatch(/\n\n(?:[^\n]+\n)*Changelog: security$/);
  });

  it("ends a GitHub pull request merge with it", async () => {
    setSetting(db, "global", "", "landing.changelog_trailer", true);
    const unit = await readyUnit(true);
    workerSaid(unit, "added");
    await onGithub(unit);
    await checkReady(ctx, unit.id);
    expect(getUnit(db, unit.id).state).toBe("merged");
    expect((await landedMessage(await mainSha())).trimEnd().split("\n").at(-1)).toBe("Changelog: added");
  });

  it("ends a GitLab merge request merge with it, and uses other when the handoff names none", async () => {
    process.env.FAKE_GLAB_ORIGIN = origin;
    process.env.FAKE_GLAB_STATE = join(root, "gl.json");
    process.env.GITLAB_HOST = "gitlab.example.com";
    try {
      setRepoForge(db, "r" as RepoId, "glab", true);
      setSetting(db, "repo", "r", "forge.repo", "gitlab.example.com/team/r");
      setSetting(db, "global", "", "forge.glab_bin", fileURLToPath(new URL("./harness/fixtures/fake-glab.mjs", import.meta.url)));
      setSetting(db, "global", "", "landing.changelog_trailer", true);
      const unit = await readyUnit(true);
      workerSaid(unit);
      const forge = forgeFor(db, getRepo(db, "r" as RepoId))!;
      const pr = await forge.openDraft({ branch: unit.branch!, base: "main", title: "t", body: "b" });
      await forge.markReady(pr.number);
      saveMergeRequest(db, {
        unitId: unit.id,
        forge: "glab",
        forgeRepo: "gitlab.example.com/team/r",
        number: pr.number,
        url: pr.url,
        branch: unit.branch!,
        headSha: unit.approvedSha!,
        baseSha: (await mainSha()) as Sha,
      });
      await checkReady(ctx, unit.id);
      expect(getUnit(db, unit.id).state).toBe("merged");
      expect((await landedMessage(await mainSha())).trimEnd().split("\n").at(-1)).toBe("Changelog: other");
    } finally {
      delete process.env.FAKE_GLAB_ORIGIN;
      delete process.env.FAKE_GLAB_STATE;
      delete process.env.GITLAB_HOST;
    }
  });

  it("leaves the message alone when the option is off", async () => {
    const unit = await readyUnit(true);
    workerSaid(unit, "fixed");
    await checkReady(ctx, unit.id);
    expect(await landedMessage(await mainSha())).not.toContain("Changelog");
  });
});
