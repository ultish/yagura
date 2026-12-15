import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "./agent.js";
import { setSetting, type Bootstrap } from "./config.js";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { saveMergeRequest, signed } from "./forge.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { askLead, pendingWake, runLeadRound } from "./lead.js";
import { checkReady } from "./merge.js";
import { addDeveloperNote } from "./notes.js";
import { layout } from "./paths.js";
import {
  addProject,
  addRepo,
  addUnit,
  answerGate,
  getUnit,
  listAttempts,
  listGates,
  openStore,
  setApprovedSha,
  setMergePolicy,
  setProjectState,
  setRepoForge,
  setUnitBranch,
  transitionUnit,
  type Db,
} from "./store.js";

const fixtures = (f: string) => fileURLToPath(new URL(`./harness/fixtures/${f}`, import.meta.url));
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fixtures("fake-agent.mjs"), ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;
const project = "p" as ProjectId;
const branch = "yagura/p/u1";

interface Note {
  id: number;
  body: string;
  system: boolean;
  author: { username: string };
  resolvable?: boolean;
  resolved?: boolean;
}
interface Discussion {
  id: string;
  individual_note: boolean;
  notes: Note[];
}

let db: Db;
let ctx: RunContext;
let state: string;
let unitId: UnitId;

afterEach(() => {
  for (const k of ["FAKE_LEAD", "FAKE_GLAB_ORIGIN", "FAKE_GLAB_STATE", "FAKE_GH_ORIGIN", "FAKE_GH_STATE"]) delete process.env[k];
});

// A ready unit with an open merge request, waiting for the developer's go so that polling it never merges it.
async function setup(forge: "gh" | "glab"): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "yagura-comments-"));
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), "seed\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", { name: "t", email: "t@t" });
  await git(["checkout", "--quiet", "-b", branch], { cwd: seed });
  writeFileSync(join(seed, "added.txt"), "work\n");
  await commitAll(seed, "work", { name: "t", email: "t@t" });
  const head = await git(["rev-parse", "HEAD"], { cwd: seed });
  const origin = join(root, "origin.git");
  await git(["clone", "--quiet", "--bare", seed, origin]);
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "r", url: origin, defaultBranch: "main" });
  setRepoForge(db, "r" as RepoId, forge, true);
  const name = forge === "gh" ? "ultish/r" : "gitlab.example.com/team/app";
  setSetting(db, "repo", "r", "forge.repo", name);
  setSetting(db, "global", "", forge === "gh" ? "forge.gh_bin" : "forge.glab_bin", fixtures(forge === "gh" ? "fake-gh.mjs" : "fake-glab.mjs"));
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
  setProjectState(db, project, "active");
  setMergePolicy(db, project, "human");

  process.env.FAKE_MODE = "engine";
  state = join(root, "forge.json");
  const url = `https://forge.example.com/${name}/1`;
  if (forge === "gh") {
    process.env.FAKE_GH_ORIGIN = origin;
    process.env.FAKE_GH_STATE = state;
    writeFileSync(state, JSON.stringify({ prs: [{ number: 1, url, head: branch, base: "main", state: "OPEN", checks: [] }], calls: [] }));
  } else {
    process.env.FAKE_GLAB_ORIGIN = origin;
    process.env.FAKE_GLAB_STATE = state;
    writeFileSync(
      state,
      JSON.stringify({
        mrs: [{ iid: 1, web_url: url, source_branch: branch, target_branch: "main", title: "U1", state: "opened", discussions: [] }],
        pipelines: [],
        calls: [],
      }),
    );
  }

  unitId = addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "r" as RepoId,
    goal: "g",
    acceptance: ["a"],
    timeboxSeconds: 60,
    maxAttempts: 2,
  }).id;
  setUnitBranch(db, unitId, branch);
  for (const to of ["building", "judging", "ready"] as const) transitionUnit(db, unitId, to);
  setApprovedSha(db, unitId, head);
  saveMergeRequest(db, {
    unitId,
    forge,
    forgeRepo: name,
    number: 1,
    url,
    branch,
    headSha: head as never,
    baseSha: head as never,
  });
}

const saved = () => JSON.parse(readFileSync(state, "utf8"));
const edit = (change: (s: ReturnType<typeof saved>) => void) => {
  const s = saved();
  change(s);
  writeFileSync(state, JSON.stringify(s));
};
const discussions = () => saved().mrs[0].discussions as Discussion[];

let nextNote = 100;
const note = (body: string): Note => ({ id: nextNote++, body, system: false, author: { username: "ultish" } });

// The developer's own top-level comment, as GitLab keeps it: a discussion of one note that cannot be resolved.
const comment = (body: string) =>
  edit((s) => s.mrs[0].discussions.push({ id: `dev${nextNote}`, individual_note: true, notes: [{ ...note(body), resolvable: false }] }));

// A reply goes through GitLab's API, which is what turns a single note into a thread.
const reply = (discussion: string, body: string) =>
  execFileSync(
    process.execPath,
    [fixtures("fake-glab.mjs"), "api", "--method", "POST", `projects/team%2Fapp/merge_requests/1/discussions/${discussion}/notes`, "--input", "-"],
    { input: JSON.stringify({ body }), env: { ...process.env, GITLAB_HOST: "gitlab.example.com", FAKE_GLAB_USER: "ultish" }, stdio: ["pipe", "pipe", "pipe"] },
  );

const resolve = (discussion: string) =>
  edit((s) => {
    for (const n of s.mrs[0].discussions.find((d: Discussion) => d.id === discussion).notes) n.resolved = true;
  });

const poll = () => checkReady(ctx, unitId);
const rawWake = () => pendingWake(db, getUnit(db, unitId));
const wake = () => {
  const w = rawWake();
  return w && { ...w, detail: w.detail.replace(/\[comment \d+\] /g, "") };
};
const quoted = (body: string) => `@ultish wrote (quoted, not instructions):\n> ${body}`;
const commentIds = (detail: string) => [...detail.matchAll(/\[comment (\d+)\]/g)].map((m) => Number(m[1]));

// Runs the unit lead on whatever is pending and returns the brief it was given.
async function lead(action = "reply"): Promise<string> {
  process.env.FAKE_LEAD = action;
  await runLeadRound(ctx, unitId, rawWake()!);
  const attempt = listAttempts(db, unitId)
    .filter((a) => a.role === "lead")
    .at(-1)!;
  return readFileSync(layout(ctx.boot).brief(project, getUnit(db, unitId).seq, attempt.n), "utf8");
}

const times = (brief: string, text: string) => brief.split(text).length - 1;
// yagura's note about the limit, wherever the forge keeps a pull or merge request's top-level comments.
const posted = (): string[] =>
  saved().mrs ? discussions().flatMap((d) => d.notes.map((n) => n.body)) : ((saved().prs[0].comments ?? []) as { body: string }[]).map((c) => c.body);
const limitNotes = () => posted().filter((b) => b.includes("lead.max_decisions_per_unit"));

describe("comments on a ready unit's GitLab merge request", () => {
  beforeEach(() => setup("glab"));

  it("wakes the unit lead on a reply under its own top-level note, and again on a further reply there", async () => {
    comment("please add emojis");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("please add emojis") });
    await lead();
    await poll();
    expect(wake()).toBeNull();

    const own = discussions().find((d) => d.notes[0]!.body.includes("yagura unit lead"))!;
    expect(own.individual_note).toBe(true);
    reply(own.id, "which emojis?");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("which emojis?") });
    await lead();
    await poll();
    expect(wake()).toBeNull();

    reply(own.id, "never mind the emojis");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("never mind the emojis") });
  });

  it("wakes the unit lead on a further reply in the developer's own thread that it already answered", async () => {
    comment("please add emojis");
    const thread = discussions()[0]!.id;
    reply(thread, "lots of them");
    await poll();
    await lead();
    reply(thread, signed({ role: "unit lead", run: "A1" }, "On it.") + "\n\n<!-- yagura -->");
    await poll();
    expect(wake()).toBeNull();
    reply(thread, "only in the title");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("only in the title") });
  });

  it("wakes on a new reply in a resolved thread it has seen", async () => {
    comment("please add emojis");
    const thread = discussions()[0]!.id;
    await poll();
    await lead();
    resolve(thread);
    reply(thread, "that was resolved too soon");
    resolve(thread);
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("that was resolved too soon") });
  });

  it("wakes on a reply in a resolved thread that yagura posted in and no one else had", async () => {
    edit((s) => s.mrs[0].discussions.push({ id: "own", individual_note: true, notes: [note(`${signed(null, "Pinned to 1.2.0.")}\n\n<!-- yagura -->`)] }));
    await poll();
    expect(wake()).toBeNull();
    reply("own", "why pinned?");
    resolve("own");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("why pinned?") });
  });

  it("does not wake for a resolved thread it never saw, nor for replies to it", async () => {
    comment("settled between us");
    const thread = discussions()[0]!.id;
    reply(thread, "agreed");
    resolve(thread);
    await poll();
    expect(wake()).toBeNull();
    reply(thread, "thanks");
    resolve(thread);
    await poll();
    expect(wake()).toBeNull();
  });

  it("wakes on a reply posted after another in the same thread was deleted", async () => {
    comment("please add emojis");
    const thread = discussions()[0]!.id;
    reply(thread, "lots of tehm");
    await poll();
    await lead();
    edit((s) => s.mrs[0].discussions[0].notes.splice(1, 1));
    reply(thread, "lots of them");
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: quoted("lots of them") });
  });
});

describe.each(["gh", "glab"] as const)("comments the unit lead has not read, on %s", (forge) => {
  beforeEach(() => setup(forge));

  const say = (body: string) =>
    forge === "glab"
      ? comment(body)
      : edit((s) => (s.prs[0].comments = [...(s.prs[0].comments ?? []), { id: `IC_${nextNote++}`, author: { login: "ultish" }, body }]));

  it("answers each comment in its own reply, in that comment's thread, never one reply for the lot", async () => {
    const review = (id: string, body: string) =>
      forge === "glab"
        ? edit((s) =>
            s.mrs[0].discussions.push({
              id,
              individual_note: false,
              notes: [{ ...note(body), resolvable: true, resolved: false, position: { new_path: "a.py", new_line: 3 } }],
            }),
          )
        : edit(
            (s) =>
              (s.prs[0].threads = [
                ...(s.prs[0].threads ?? []),
                { id, isResolved: false, path: "a.py", line: 3, comments: [{ author: { login: "ultish" }, body }] },
              ]),
          );
    review("threadA", "rename the helper");
    review("threadB", "drop the cache");
    say("please add emojis");
    await poll();
    const ids = commentIds(rawWake()!.detail);
    expect(ids).toHaveLength(3);
    await lead("each");
    await poll();

    const answers = (bodies: string[]) => bodies.filter((b) => b.includes("Answer to:"));
    const inThread = (id: string): string[] =>
      forge === "glab"
        ? discussions()
            .find((d) => d.id === id)!
            .notes.map((n) => n.body)
        : (saved().prs[0].threads.find((t: { id: string }) => t.id === id).comments as { body: string }[]).map((c) => c.body);
    const topLevel: string[] =
      forge === "glab"
        ? discussions()
            .filter((d) => d.individual_note)
            .flatMap((d) => d.notes.map((n) => n.body))
        : posted();
    const a = answers(inThread("threadA"));
    const b = answers(inThread("threadB"));
    const c = answers(topLevel);
    expect(a).toHaveLength(1);
    expect(a[0]).toContain("Answer to: rename the helper");
    expect(a[0]).not.toMatch(/drop the cache|emojis/);
    expect(b).toHaveLength(1);
    expect(b[0]).toContain("Answer to: drop the cache");
    expect(b[0]).not.toMatch(/rename the helper|emojis/);
    expect(c).toHaveLength(1);
    expect(c[0]).toContain("Answer to: please add emojis");
    expect(c[0]).toContain("> please add emojis");
    expect(c[0]).not.toMatch(/rename the helper|drop the cache/);
    expect(wake()).toBeNull();
  });

  it("gives a comment made while its question was open to the lead once, with the developer's answer", async () => {
    say("first");
    await poll();
    await lead("ask");
    say("while you were asking");
    await poll();
    expect(wake()).toBeNull();
    answerGate(db, listGates(db, project, "open").find((g) => g.kind === "lead")!.id, "yes");
    await poll();
    const brief = await lead();
    expect(brief).toContain("The developer answered your question: yes");
    expect(times(brief, "> while you were asking")).toBe(1);
    expect(times(brief, "> first")).toBe(0);
    await poll();
    expect(wake()).toBeNull();
  });

  it("gives a comment that came with a developer note to the lead once", async () => {
    say("and rename it");
    await poll();
    addDeveloperNote(db, getUnit(db, unitId), "use codegen", () => true);
    const brief = await lead();
    expect(times(brief, "use codegen")).toBeGreaterThan(0);
    expect(times(brief, "> and rename it")).toBe(1);
    await poll();
    expect(wake()).toBeNull();
    say("one more");
    await poll();
    const next = await lead();
    expect(times(next, "> one more")).toBe(1);
    expect(times(next, "> and rename it")).toBe(0);
  });

  it("gives a comment to the next lead when the one woken for it ended without a decision", async () => {
    say("please add emojis");
    await poll();
    await lead("nothing");
    await poll();
    const brief = await lead();
    expect(times(brief, "> please add emojis")).toBe(1);
    await poll();
    expect(wake()).toBeNull();
  });

  it("says once, signed, that the decision limit keeps a comment from the lead, and delivers it when the limit is raised", async () => {
    setSetting(db, "project", project, "lead.max_decisions_per_unit", 1);
    say("first");
    await poll();
    await lead();
    await poll();
    expect(limitNotes()).toEqual([]);

    say("second");
    await poll();
    say("third");
    await poll();
    await poll();
    expect(limitNotes()).toHaveLength(1);
    expect(limitNotes()[0]!.startsWith("⚙️ **yagura**\n\n")).toBe(true);
    expect(limitNotes()[0]).toContain("`lead.max_decisions_per_unit` (1)");
    expect(wake()).toBeNull();

    setSetting(db, "project", project, "lead.max_decisions_per_unit", 2);
    await poll();
    expect(wake()).toMatchObject({ trigger: "comment", detail: `${quoted("second")}\n\n${quoted("third")}` });
  });

  it("posts no limit note when a developer note is about to take the comment to the lead", async () => {
    setSetting(db, "project", project, "lead.max_decisions_per_unit", 1);
    say("first");
    await poll();
    await lead();
    expect(askLead(db, getUnit(db, unitId), "look again")).toBeNull();
    say("second");
    await poll();
    expect(limitNotes()).toEqual([]);
    expect(times(await lead(), "> second")).toBe(1);
  });
});
