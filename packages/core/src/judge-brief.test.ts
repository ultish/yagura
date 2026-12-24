import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { ProjectId, RepoId, UnitId } from "./domain.js";
import { judgeContext, lastJudged, renderJudgeBrief, type JudgeBrief } from "./judge.js";
import { layout } from "./paths.js";
import { putRecord } from "./records.js";
import { writeSpec } from "./spec.js";
import { addProject, addRepo, addUnit, createAttempt, getUnit, openStore, updateAttempt, type Db } from "./store.js";
import { addDecision, addProposal, addMessage, createThread, linkThreadProject } from "./threads.js";

const project = "p" as ProjectId;
let db: Db;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "yagura-judge-brief-"));
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "r", url: "file:///nowhere", defaultBranch: "main" });
  addProject(db, { id: project, name: "P", goal: "g", predicate: "x", repos: ["r" as RepoId] });
});

const thread = (title: string, decisions: string[]) => {
  const t = createThread(db, { title });
  linkThreadProject(db, t.id, project);
  const m = addMessage(db, { threadId: t.id, role: "human", body: "hi" });
  for (const d of decisions) addDecision(db, { threadId: t.id, text: d, sourceMessageId: m.id });
  return t;
};
const unit = (origin: number | null): UnitId => {
  const id = addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 3 }).id;
  if (origin !== null) db.prepare("UPDATE units SET origin_proposal_id = ? WHERE id = ?").run(origin, id);
  return id;
};
const render = (c: { spec: string | null; decisions: string[]; since?: JudgeBrief["since"] }) =>
  renderJudgeBrief({
    unit: "p/U1",
    goal: "g",
    acceptance: ["a"],
    context: [],
    notes: [],
    checkout: "/c",
    head: "a".repeat(40) as never,
    diffBase: "b".repeat(40) as never,
    timeboxMinutes: 20,
    diff: "",
    environment: "",
    worker: [],
    runs: [],
    ci: "",
    lastRound: [],
    since: null,
    ...c,
    standing: "",
  } satisfies JudgeBrief);

describe("what a judge brief carries from the project's thinking", () => {
  it("has the spec, and only the decisions of the thread whose proposal made the unit", () => {
    const mine = thread("mine", ["use sqlite"]);
    thread("other", ["use postgres"]);
    const proposal = addProposal(db, { threadId: mine.id, messageId: null, body: {} });
    writeSpec(db, project, "# Spec\n\nthe daemon is deterministic", "test");
    const ctx = judgeContext(db, getUnit(db, unit(proposal.id)));
    const text = render(ctx);
    expect(text).toContain("the daemon is deterministic");
    expect(text).toContain("use sqlite");
    expect(text).not.toContain("use postgres");
  });

  it("has no thread decisions for a unit with no origin proposal", () => {
    thread("t", ["use sqlite"]);
    writeSpec(db, project, "# Spec\n\nbody text", "test");
    const ctx = judgeContext(db, getUnit(db, unit(null)));
    expect(ctx.decisions).toEqual([]);
    const text = render(ctx);
    expect(text).not.toContain("use sqlite");
    expect(text).toContain("body text");
  });

  it("still renders when the project has no spec", () => {
    const ctx = judgeContext(db, getUnit(db, unit(null)));
    expect(ctx.spec).toBeNull();
    const text = render(ctx);
    expect(text).toContain("# yagura brief: judge p/U1");
    expect(text).not.toContain("## SPEC");
  });

  it("tells the judge to report a conflict between a decision and the spec", () => {
    const text = render({ spec: "s", decisions: ["D1: x"] });
    expect(text).toMatch(/conflict/i);
    expect(text).toMatch(/newer/i);
  });
});

describe("what a judge brief says about time", () => {
  it("gives the judge its minutes and tells it to keep its checks small", () => {
    const brief = render({ spec: null, decisions: [] });
    expect(brief).toMatch(/You have 20 minutes in all/);
    expect(brief).toMatch(/Check what the change touches, not every component/);
  });
});

describe("what a later judge is told about the round before", () => {
  const judged = (id: UnitId, findings: string[] | null) => {
    const a = createAttempt(db, id, "claude", null);
    db.prepare("UPDATE attempts SET role = 'judge' WHERE id = ?").run(a.id);
    updateAttempt(db, a.id, { state: findings ? "handed_off" : "failed" });
    if (findings) putRecord(db, a.id, "judge", "", { verdict: "changes", runs: [], findings, question: null } as never);
    return a.id;
  };

  it("keeps the last findings when a judge failed without a verdict after them", () => {
    const id = unit(null);
    expect(lastJudged(db, id)).toBeNull();
    judged(id, ["a.ts:1 old"]);
    const second = judged(id, ["b.ts:2 newer"]);
    judged(id, null);
    expect(lastJudged(db, id)).toMatchObject({ attempt: { id: second }, findings: ["b.ts:2 newer"] });
  });

  it("says nothing of an earlier round on the first one", () => {
    expect(render({ spec: null, decisions: [] })).not.toContain("SINCE THE LAST ROUND");
  });

  it("asks for the whole change to be judged, and says when the head did not move", () => {
    const text = render({ spec: null, decisions: [], since: { head: "a".repeat(40) as never, changed: "", runs: [] } });
    expect(text).toContain("judge the whole change");
    expect(text).toContain("Nothing changed since: the head is the same.");
  });
});
