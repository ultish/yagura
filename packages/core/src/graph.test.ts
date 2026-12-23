import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import type { ProjectId, RepoId } from "./domain.js";
import { projectGraph } from "./graph.js";
import { layout } from "./paths.js";
import { applyDelta, PlanDelta } from "./plan.js";
import { applyProposal } from "./proposal.js";
import { addProject, addRepo, addUnit, getUnitBySeq, openStore, transitionUnit, type Db } from "./store.js";
import { addDecision, addProposal, createThread, linkThreadProject } from "./threads.js";

const project = "orders" as ProjectId;
let db: Db;
let boot: Bootstrap;
let home: string;

const unit = (key: string, after: string[] = []) => ({ key, repo: "r", title: `write ${key}`, goal: `write ${key}`, acceptance: ["a"], after });
const planRound = (drain: number, ...units: ReturnType<typeof unit>[]) => {
  db.prepare("INSERT INTO drains (id, project_id, delta_json, applied, started_at) VALUES (?, ?, ?, 1, ?)").run(
    drain,
    project,
    JSON.stringify({ summary: `round ${drain} plan` }),
    "2026-01-01T00:00:00.000Z",
  );
  applyDelta(db, project, PlanDelta.parse({ add: units }), drain);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yagura-graph-"));
  boot = { home, skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "r", url: "file:///r", defaultBranch: "main" });
  addProject(db, { id: project, name: "Orders", goal: "g", predicate: "x", repos: ["r" as RepoId] });
});

describe("the project graph", () => {
  it("groups units by the proposal that amended them in and by the planning round, and leaves the rest ungrouped", async () => {
    planRound(7, unit("a"), unit("b", ["a"]));
    addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: "by hand", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
    const thread = createThread(db, { title: "Checkout rework" });
    linkThreadProject(db, thread.id, project);
    const kept = addDecision(db, { threadId: thread.id, text: "Keep the cart in the session", sourceMessageId: null });
    const old = addDecision(db, { threadId: thread.id, text: "Cart lives in the db", sourceMessageId: null });
    addDecision(db, { threadId: thread.id, text: "Use the session cart", sourceMessageId: null, supersedes: old.id });
    const p = addProposal(db, {
      threadId: thread.id,
      messageId: null,
      body: { summary: "Add the payment steps", amend: [{ project, units: [unit("pay", ["orders/U1"]), unit("refund", ["pay"])] }] },
    });
    await applyProposal({ db, boot }, p.id);
    const late = addDecision(db, { threadId: thread.id, text: "Said after the proposal", sourceMessageId: null });
    db.prepare("UPDATE thread_decisions SET created_at = ? WHERE id <> ?").run("2020-01-01T00:00:00.000Z", late.id);
    db.prepare("UPDATE thread_decisions SET created_at = ? WHERE id = ?").run("2030-01-01T00:00:00.000Z", late.id);
    db.prepare("UPDATE proposals SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", p.id);
    transitionUnit(db, getUnitBySeq(db, project, 1).id, "building");

    const g = projectGraph(db, project);
    expect(g.nodes.map((n) => [n.seq, n.state, n.group])).toEqual([
      [1, "building", "round:7"],
      [2, "waiting", "round:7"],
      [3, "waiting", null],
      [4, "waiting", `proposal:${p.id}`],
      [5, "waiting", `proposal:${p.id}`],
    ]);
    expect(g.edges).toEqual([
      { from: 2, to: 1 },
      { from: 4, to: 1 },
      { from: 5, to: 4 },
    ]);
    expect(g.groups).toEqual([
      { key: "round:7", kind: "round", label: "Planning round 7", detail: "round 7 plan", threadId: null, decisions: [] },
      {
        key: `proposal:${p.id}`,
        kind: "proposal",
        label: "Add the payment steps",
        detail: null,
        threadId: thread.id,
        decisions: [
          { id: kept.id, text: "Keep the cart in the session" },
          { id: expect.any(Number), text: "Use the session cart" },
        ],
      },
    ]);
  });

  it("lists every unit of a long project and none of another project's", () => {
    addProject(db, { id: "other", name: "Other", goal: "g", predicate: "x", repos: ["r" as RepoId] });
    for (let i = 0; i < 40; i++)
      addUnit(db, { projectId: project, type: "work", repoId: "r" as RepoId, goal: `g${i}`, acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
    addUnit(db, { projectId: "other" as ProjectId, type: "work", repoId: "r" as RepoId, goal: "x", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
    const g = projectGraph(db, project);
    expect(g.nodes).toHaveLength(40);
    expect(g.groups).toEqual([]);
  });
});

describe("recording a unit's origin", () => {
  it("backfills units from applied proposals when the database is upgraded, and leaves the rest alone", async () => {
    const path = join(home, "old.db");
    let old = openStore(path);
    addRepo(old, { id: "r", url: "file:///r", defaultBranch: "main" });
    addProject(old, { id: project, name: "Orders", goal: "g", predicate: "x", repos: ["r" as RepoId] });
    for (const g of ["one", "two", "three"])
      addUnit(old, { projectId: project, type: "work", repoId: "r" as RepoId, goal: g, acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
    const t = createThread(old, { title: "t" });
    const p = addProposal(old, { threadId: t.id, messageId: null, body: { summary: "Made U1 and U3" } });
    old.prepare("UPDATE proposals SET state = 'applied', result_json = ? WHERE id = ?").run(JSON.stringify({ units: { orders: ["U1", "U3"] } }), p.id);
    old.exec(
      "DROP INDEX events_unit; DROP INDEX events_attempt; DROP TABLE shot_diffs; DROP INDEX artifacts_sha; DROP INDEX evidence_runs_stdout; DROP INDEX evidence_runs_stderr; ALTER TABLE evidence_runs DROP COLUMN files_deleted; ALTER TABLE thread_sessions DROP COLUMN harness; ALTER TABLE attempts DROP COLUMN notes_sha; DROP TABLE project_prompt_versions; DROP TABLE prompt_suggestions; DROP TABLE prompt_review_findings; DROP TABLE prompt_reviews; ALTER TABLE units DROP COLUMN origin_proposal_id; ALTER TABLE units DROP COLUMN held_at; ALTER TABLE units DROP COLUMN hold_reason; ALTER TABLE units DROP COLUMN auto_merge_at; ALTER TABLE units DROP COLUMN auto_merge_waiting; ALTER TABLE units DROP COLUMN run_next; ALTER TABLE project_repos DROP COLUMN target; DROP TABLE branch_revert_scans; DROP TABLE scope_changes; UPDATE schema_version SET version = 11",
    );
    old.close();
    old = openStore(path);
    const origins = (old.prepare("SELECT seq, origin_proposal_id AS o FROM units ORDER BY seq").all() as { seq: number; o: number | null }[]).map((r) => [
      r.seq,
      r.o,
    ]);
    expect(origins).toEqual([
      [1, p.id],
      [2, null],
      [3, p.id],
    ]);
    expect(projectGraph(old, project).nodes.map((n) => n.group)).toEqual([`proposal:${p.id}`, null, `proposal:${p.id}`]);
  });
});
