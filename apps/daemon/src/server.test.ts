import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  addDecision,
  addGate,
  addMessage,
  beginTurn,
  endTurn,
  runQueuedTurns,
  runningTurn,
  createThread,
  addProject,
  addRepo,
  addUnit,
  commitAll,
  createAttempt,
  git,
  layout,
  listMessages,
  openStore,
  putArtifact,
  setDebug,
  setSetting,
  claudeAdapter,
  parseClaudeLine,
  saveMergeRequest,
  transitionUnit,
  updateAttempt,
  type AttemptId,
  type Bootstrap,
  type Db,
  type ProjectId,
  type RepoId,
  type UnitId,
} from "@yagura/core";
import { createApp } from "./server.js";

let db: Db;
let boot: Bootstrap;
let app: ReturnType<typeof createApp>;
const project = "orders" as ProjectId;

beforeEach(() => {
  boot = { home: mkdtempSync(join(tmpdir(), "yagura-api-")), skillsDir: "", bind: "0.0.0.0", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  addRepo(db, { id: "testbed", url: "file:///tb", defaultBranch: "main" });
  addProject(db, {
    id: project,
    name: "Orders",
    goal: "ship it",
    predicate: "done",

    repos: ["testbed" as RepoId],
    refs: ["gitlab#7"],
  });
  const unit = addUnit(db, {
    projectId: project,
    type: "work",
    repoId: "testbed" as RepoId,
    goal: "Implement create",
    acceptance: ["a"],
    timeboxSeconds: 60,
    maxAttempts: 2,
  });
  transitionUnit(db, unit.id, "building");
  const attempt = createAttempt(db, unit.id, "claude", null);
  updateAttempt(db, attempt.id, { state: "running", pid: 999999, role: "worker" });
  const log = layout(boot).log(project, unit.seq, attempt.n);
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(
    log,
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m", plugins: [] }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "reading the store" }] } }),
      "",
    ].join("\n"),
  );
  addGate(db, { projectId: project, unitId: unit.id, kind: "land", question: "Land U1?", options: ["land", "hold"], defaultOption: "hold" });
  db.prepare("INSERT INTO search (body, kind, ref_id, project_id) VALUES ('touched PaymentService retry path', 'handoff', ?, ?)").run(attempt.id, project);
  app = createApp({ db, boot, token: "secret", pollMs: 10 });
});

const get = (path: string) => app.request(path, { headers: { authorization: "Bearer secret" } });
const post = (path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) });

describe("daemon API", () => {
  it("reports each project's last activity as the newest event, unit change, or its creation", async () => {
    addProject(db, { id: "quiet" as ProjectId, name: "Quiet", goal: "g", predicate: "done", repos: ["testbed" as RepoId] });
    db.prepare("DELETE FROM events WHERE project_id = 'quiet'").run();
    const read = async (id: string) =>
      ((await (await get("/api/projects")).json()) as { project: { id: string; createdAt: string }; lastActivityAt: string }[]).find(
        (p) => p.project.id === id,
      )!;
    const quiet = await read("quiet");
    expect(quiet.lastActivityAt).toBe(quiet.project.createdAt);
    db.prepare("INSERT INTO events (ts, type, project_id, data_json) VALUES ('2099-01-02T03:04:05.000Z', 'unit.state', 'quiet', '{}')").run();
    expect((await read("quiet")).lastActivityAt).toBe("2099-01-02T03:04:05.000Z");
    db.prepare("UPDATE units SET updated_at = '2099-06-01T00:00:00.000Z' WHERE project_id = ?").run(project);
    expect((await read(project)).lastActivityAt).toBe("2099-06-01T00:00:00.000Z");
  });

  it("lists each unit waiting on an unmerged unit of another project, until it merges", async () => {
    addProject(db, { id: "billing" as ProjectId, name: "Billing", goal: "bill", predicate: "done", repos: ["testbed" as RepoId] });
    const on = addUnit(db, { projectId: project, type: "work", repoId: "testbed" as RepoId, goal: "x", acceptance: ["a"], timeboxSeconds: 60, maxAttempts: 2 });
    const mine = addUnit(db, {
      projectId: "billing" as ProjectId,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "y",
      acceptance: ["a"],
      after: [on.id],
      timeboxSeconds: 60,
      maxAttempts: 2,
    });
    const waits = async (id: string) =>
      ((await (await get("/api/projects")).json()) as { project: { id: string }; unitWaits: unknown[] }[]).find((p) => p.project.id === id)!.unitWaits;
    expect(await waits("billing")).toEqual([{ seq: mine.seq, on: { projectId: project, seq: on.seq } }]);
    expect(await waits(project)).toEqual([]);
    for (const state of ["building", "judging", "ready", "merged"] as const) transitionUnit(db, on.id, state);
    expect(await waits("billing")).toEqual([]);
  });

  it("serves the project graph with every unit, its state, its after-edges, and its origin group", async () => {
    const second = addUnit(db, {
      projectId: project,
      type: "work",
      repoId: "testbed" as RepoId,
      goal: "Implement list",
      acceptance: ["a"],
      after: [1 as never],
      timeboxSeconds: 60,
      maxAttempts: 2,
    });
    db.prepare("INSERT INTO drains (id, project_id, delta_json, applied, started_at) VALUES (3, ?, '{\"summary\":\"first slice\"}', 1, 'x')").run(project);
    db.prepare("UPDATE units SET created_by_drain_id = 3 WHERE id = ?").run(second.id);
    const res = await get(`/api/projects/${project}/graph`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      nodes: [
        { seq: 1, title: "Implement create", state: "building", repoId: "testbed", group: null },
        { seq: 2, title: "Implement list", state: "waiting", repoId: "testbed", group: "round:3" },
      ],
      edges: [{ from: 2, to: 1 }],
      groups: [{ key: "round:3", kind: "round", label: "Planning round 3", detail: "first slice", threadId: null, decisions: [] }],
    });
    expect((await get("/api/projects/nope/graph")).status).toBe(404);
  });

  it("wakes a stuck unit's lead with the developer's note, says why when it cannot, and retries a stuck unit", async () => {
    const url = `/api/projects/${project}/units/1/wake`;
    db.prepare("UPDATE units SET state = 'dropped' WHERE seq = 1").run();
    const refused = await post(url, { note: "look" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("U1 is dropped; its unit lead has nothing left to decide");
    db.prepare("UPDATE units SET state = 'building' WHERE seq = 1").run();
    expect((await post(url, { note: "I want emojis" })).status).toBe(200);
    expect(db.prepare("SELECT json_extract(data_json, '$.note') AS note FROM events WHERE type = 'lead.wake'").all()).toEqual([{ note: "I want emojis" }]);
    db.prepare("DELETE FROM events WHERE type = 'lead.wake'").run();
    db.prepare("UPDATE units SET state = 'stuck' WHERE seq = 1").run();
    expect((await post(url, { note: "I want emojis" })).status).toBe(200);
    const lead = createAttempt(db, 1 as never, "claude", null);
    updateAttempt(db, lead.id, { state: "running", role: "lead" });
    const twice = await post(url, {});
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { error: string }).error).toBe("U1's unit lead is already deciding");
    updateAttempt(db, lead.id, { state: "handed_off" });
    expect((await post(`/api/projects/${project}/units/1/retry`, { note: "try the store" })).status).toBe(200);
    expect(db.prepare("SELECT state FROM units WHERE seq = 1").get()).toEqual({ state: "waiting" });
    expect(db.prepare("SELECT body FROM developer_notes").all()).toEqual([{ body: "try the store" }]);
  });

  it("takes a note on a unit, keeps it exactly, says what became of it, and refuses an empty one or a finished unit", async () => {
    const url = `/api/projects/${project}/units/1/note`;
    expect((await post(url, { note: "  \n " })).status).toBe(409);
    const text = "It is `pnpm run codegen`,\n\nnot generate.";
    const res = await post(url, { note: text });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { note: { body: string; delivery: { kind: string } } }).note).toMatchObject({ body: text, delivery: { kind: "sent" } });
    expect(db.prepare("SELECT body FROM steers").all()).toEqual([{ body: expect.stringContaining(text) }]);
    const story = (await (await get(`/api/projects/${project}/units/1/story`)).json()) as { takesNotes: boolean; notes: { body: string }[] };
    expect(story).toMatchObject({ takesNotes: true, notes: [{ body: text }] });
    db.prepare("UPDATE units SET state = 'dropped' WHERE seq = 1").run();
    expect((await post(url, { note: "late" })).status).toBe(409);
    expect(((await (await get(`/api/projects/${project}/units/1/story`)).json()) as { takesNotes: boolean }).takesNotes).toBe(false);
  });

  it("drops a unit whose agent is running, and refuses to drop it twice", async () => {
    const path = "/api/projects/orders/units/1/cancel";
    const res = await post(path, { reason: "not needed" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ state: "dropped" });
    const story = (await (await get("/api/projects/orders/units/1/story")).json()) as { now: { headline: string; detail: string[] } };
    expect(story.now).toEqual({ headline: "Dropped.", detail: ["The developer dropped it: not needed"] });

    const again = await post(path, {});
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "U1 is dropped and cannot be dropped" });
  });

  it("refuses auto-merge on a unit that is not ready, and says why", async () => {
    const res = await post("/api/projects/orders/units/1/auto-merge", { enabled: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/auto-merge can be enabled on a ready unit/);
  });

  it("holds a unit and releases it, saying why when it cannot", async () => {
    const hold = await post("/api/projects/orders/units/1/hold", { note: "schema not deployed" });
    expect(hold.status).toBe(200);
    expect(await hold.json()).toMatchObject({ heldAt: expect.any(String), holdReason: "schema not deployed" });
    const story = (await (await get("/api/projects/orders/units/1/story")).json()) as { now: { headline: string; detail: string[] } };
    expect(story.now.detail).toEqual(["schema not deployed"]);
    expect(db.prepare("SELECT state FROM attempts WHERE id = 1").get()).toEqual({ state: "running" });

    const again = await post("/api/projects/orders/units/1/hold", {});
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "U1 is already paused" });

    const released = await post("/api/projects/orders/units/1/release", { note: "deployed" });
    expect(await released.json()).toMatchObject({
      heldAt: null,
      holdReason: null,
      notes: ["Paused by the developer: schema not deployed", "Resumed by the developer: deployed"],
    });
    expect((await post("/api/projects/orders/units/1/release", {})).status).toBe(409);
  });

  it("marks a unit to run next and takes the mark off, saying why when it cannot", async () => {
    const marked = await post("/api/projects/orders/units/1/run-next", {});
    expect(marked.status).toBe(200);
    expect(await marked.json()).toMatchObject({ runNext: 1 });
    expect((await post("/api/projects/orders/units/1/run-next", {})).status).toBe(409);
    expect(await (await post("/api/projects/orders/units/1/run-next", { enabled: false })).json()).toMatchObject({ runNext: null });
    const again = await post("/api/projects/orders/units/1/run-next", { enabled: false });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "U1 is not marked to run next" });
  });

  it("imports, lists, exports, and deletes environment templates, all in the store", async () => {
    const post = (path: string, body: object) =>
      app.request(path, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post("/api/templates/import", { yaml: "name: box\nprovider: local-process\ncapacity: 1\n" })).status).toBe(201);
    expect((await post("/api/templates/import", { yaml: "name: Bad\n" })).status).toBe(400);
    expect(((await (await get("/api/templates")).json()) as { name: string }[]).map((t) => t.name)).toEqual(["box"]);
    const exported = await get("/api/templates/box/export");
    expect(exported.headers.get("content-type")).toMatch(/^text\/yaml/);
    expect(await exported.text()).toMatch(/^name: box\n/);
    expect(await (await post("/api/templates/box/delete", {})).json()).toEqual([]);
  });

  it("shows and saves a project's spec, which asks the planner to look again", async () => {
    expect(await (await get(`/api/projects/${project}/spec`)).json()).toEqual({ text: "", updatedBy: null, updatedAt: null });
    const saved = await app.request(`/api/projects/${project}/spec`, {
      method: "PUT",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ text: "# orders\n\n## Goal\n\nship it\n" }),
    });
    expect(await saved.json()).toMatchObject({ text: "# orders\n\n## Goal\n\nship it\n", updatedBy: "developer" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'project.spec_changed'").get()).toEqual({ n: 1 });
  });

  it("shows each role's guidance with where it comes from, and sets and resets a project's", async () => {
    const put = (body: object) =>
      app.request("/api/prompts", {
        method: "PUT",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    type View = {
      roles: { role: string; source: string; project: string | null; notes: string | null; lastAttemptId: number | null }[];
      allNotes: string | null;
    };
    const view = (await (await get(`/api/prompts?project=${project}`)).json()) as View;
    expect(view.roles.map((r) => r.role)).toEqual(["planner", "worker", "judge", "lead", "doctor"]);
    expect(view.roles.find((r) => r.role === "worker")).toMatchObject({ source: "default", lastAttemptId: expect.any(Number) });
    const set = (await (
      await put({ scope: "project", projectId: project, role: "planner", kind: "guidance", text: "One unit per feature, with its tests." })
    ).json()) as View;
    expect(set.roles.find((r) => r.role === "planner")).toMatchObject({ source: "project", project: "One unit per feature, with its tests.\n" });
    await put({ scope: "project", projectId: project, role: "all", kind: "notes", text: "Python 3.9 only." });
    const reset = (await (await put({ scope: "project", projectId: project, role: "planner", kind: "guidance", text: null })).json()) as View;
    expect(reset.roles.find((r) => r.role === "planner")!.source).toBe("default");
    expect(reset.allNotes).toBe("Python 3.9 only.\n");
    expect((await put({ scope: "project", projectId: project, role: "watchman", kind: "guidance", text: "x" })).status).toBe(400);
  });

  it("gives a project role's guidance and note versions with how work went under each", async () => {
    const save = (text: string) =>
      app.request("/api/prompts", {
        method: "PUT",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ scope: "project", projectId: project, role: "worker", kind: "notes", text }),
      });
    await save("Use tabs.");
    await save("Use spaces.");
    const history = (await (await get(`/api/prompts/history?project=${project}&role=worker`)).json()) as {
      guidance: { sha: string | null; current: boolean }[];
      notes: { text: string; current: boolean; units: number }[];
    };
    expect(history.notes.map((v) => [v.text, v.current, v.units])).toEqual([
      [null, false, 1],
      ["", false, 0],
      ["Use tabs.\n", false, 0],
      ["Use spaces.\n", true, 0],
    ]);
    expect(history.guidance.map((v) => [v.sha === null, v.current])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(JSON.stringify(history.notes)).not.toMatch(/cost|token/i);
    expect((await get(`/api/prompts/history?project=${project}&role=doctor`)).status).toBe(400);
    expect((await get("/api/prompts/history?project=nope&role=worker")).status).toBe(404);
  });

  it("starts a prompt review, and changes a prompt only when its suggestion is accepted, edited or not", async () => {
    const url = `/api/projects/${project}/prompt-reviews`;
    const started = await post(url, {});
    expect(started.status).toBe(202);
    expect((await post(url, {})).status).toBe(409);
    const { id } = (await started.json()) as { id: number };
    db.prepare("UPDATE prompt_reviews SET state = 'done', summary = 'two gaps', units_json = '[1]' WHERE id = ?").run(id);
    const add = db.prepare(
      "INSERT INTO prompt_suggestions (review_id, role, kind, cause, text, why, units_json, base_sha) VALUES (?, ?, 'notes', 'judge', ?, 'w', '[1]', 's')",
    );
    for (const role of ["worker", "judge", "lead"]) add.run(id, role, `for the ${role}`);
    type Review = { state: string; summary: string; suggestions: { id: number; state: string; after: string; units: number[] }[] };
    const read = async () => ((await (await get(url)).json()) as Review[])[0]!;
    const [first, second, third] = (await read()).suggestions;
    expect(await read()).toMatchObject({ state: "done", summary: "two gaps" });
    expect(first).toMatchObject({ units: [1], after: "for the worker\n" });
    const notes = async () =>
      Object.fromEntries(
        ((await (await get(`/api/prompts?project=${project}`)).json()) as { roles: { role: string; notes: string | null }[] }).roles.map((r) => [
          r.role,
          r.notes,
        ]),
      );
    expect(await notes()).toMatchObject({ worker: null, judge: null, lead: null });

    expect((await post(`/api/prompt-suggestions/${first!.id}/accept`, {})).status).toBe(200);
    expect((await post(`/api/prompt-suggestions/${second!.id}/accept`, { text: "my words" })).status).toBe(200);
    expect((await post(`/api/prompt-suggestions/${third!.id}/reject`, {})).status).toBe(200);
    expect(await notes()).toMatchObject({ worker: "for the worker\n", judge: "my words\n", lead: null });
    expect((await read()).suggestions.map((s) => s.state)).toEqual(["accepted", "accepted", "rejected"]);
    expect((await post(`/api/prompt-suggestions/${third!.id}/accept`, {})).status).toBe(409);
    expect((await post(`/api/projects/nope/prompt-reviews`, {})).status).toBe(404);
  });

  it("requires the token when bound beyond localhost, by header or query", async () => {
    expect((await app.request("/api/projects")).status).toBe(401);
    expect((await app.request("/api/projects?token=secret")).status).toBe(200);
    expect((await get("/api/health")).status).toBe(200);
  });

  it("summarizes projects and returns a project's units with their attempts", async () => {
    expect(await (await get("/api/projects")).json()).toMatchObject([{ project: { id: "orders" }, workCounts: { building: 1 }, running: 1, openGates: 1 }]);
    const detail = (await (await get("/api/projects/orders")).json()) as { units: { seq: number; attempts: unknown[] }[] };
    expect(detail.units).toMatchObject([{ seq: 1, state: "building", attempts: [{ n: 1, state: "running" }] }]);
    expect((await get("/api/projects/nope")).status).toBe(404);
  });

  it("tells a unit's story, records a disagreement on it, and refuses one without a reason", async () => {
    const story = (await (await get("/api/projects/orders/units/1/story")).json()) as { unit: { seq: number }; entries: unknown[] };
    expect(story.unit.seq).toBe(1);
    expect(await (await post("/api/projects/orders/units/1/disagreements", { ref: "a1:chose:0", about: "x", reason: " ", action: "note" })).json()).toEqual({
      error: "say why you disagree",
    });
    expect((await post("/api/projects/orders/units/1/disagreements", { ref: "a1:chose:0", about: "x", reason: "r", action: "maybe" })).status).toBe(400);
    const made = await post("/api/projects/orders/units/1/disagreements", {
      ref: "a1:chose:0",
      about: "skipping tests",
      reason: "always add one",
      action: "note",
    });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ about: "skipping tests", reason: "always add one", action: "note", state: "noted" });
    const after = (await (await get("/api/projects/orders/units/1/story")).json()) as { entries: { who: string; body: string }[] };
    expect(after.entries.at(-1)).toMatchObject({ who: "You disagreed", body: "About skipping tests: always add one" });
  });

  it("offers to fix a disagreement in an unmerged unit, hands it to the running agent, and refuses the choice its state does not offer", async () => {
    const url = "/api/projects/orders/units/1/disagreements";
    const d = { ref: "general", about: "the unit as a whole", reason: "use the store" };
    expect(await (await get(url)).json()).toMatchObject({ choices: ["fix", "note"] });
    const refused = await post(url, { ...d, action: "follow-up" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "U1 is building; you can fix or note, not follow-up" });
    const made = await post(url, { ...d, action: "fix" });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ action: "fix", state: "noted", delivery: expect.stringContaining("Sent to the running worker") });
    expect(db.prepare("SELECT body FROM steers").all()).toEqual([{ body: expect.stringContaining("use the store") }]);
    db.prepare("UPDATE units SET state = 'merged' WHERE seq = 1").run();
    expect(await (await get(url)).json()).toEqual({ choices: ["follow-up", "note"], fix: null });
    expect((await post(url, { ...d, action: "fix" })).status).toBe(400);
  });

  it("lists running agents against the cap", async () => {
    expect(await (await get("/api/agents")).json()).toMatchObject({
      attempts: [{ state: "running", unit: { seq: 1, goal: "Implement create" } }],
      caps: { maxParallelAgents: 4, running: 1 },
    });
  });

  it("sends the timebox the attempt's role runs under, not the unit's worker timebox", async () => {
    const box = async () => ((await (await get("/api/attempts/1")).json()) as { timeboxSeconds: number }).timeboxSeconds;
    db.prepare("UPDATE attempts SET role = 'worker' WHERE id = 1").run();
    expect(await box()).toBe(60);
    db.prepare("UPDATE attempts SET role = 'judge' WHERE id = 1").run();
    expect(await box()).toBe(1200);
    await post("/api/settings", { scope: "global", key: "timebox.judge_seconds", value: 600 });
    expect(await box()).toBe(600);
  });

  it("sends an agent's context window resolved from model.context_windows, falling back as the resume logic does", async () => {
    const window = async () => ((await (await get("/api/attempts/1")).json()) as { contextWindow: number }).contextWindow;
    db.prepare("UPDATE attempts SET model = 'My-LLM-v2' WHERE id = 1").run();
    expect(await window()).toBe(200_000);
    await post("/api/settings", { scope: "global", key: "model.context_windows", value: ["my-llm*=500000"] });
    expect(await window()).toBe(500_000);
    db.prepare("UPDATE attempts SET model = 'other[1m]' WHERE id = 1").run();
    expect(await window()).toBe(1_000_000);
    db.prepare("UPDATE attempts SET model = NULL WHERE id = 1").run();
    expect(await window()).toBe(200_000);
  });

  it("returns an agent's log as parsed events, resumable by line", async () => {
    const log = (await (await get("/api/attempts/1/log")).json()) as { lines: { events: { kind: string }[] }[]; next: number };
    expect(log.next).toBe(2);
    expect(log.lines.map((l) => l.events[0]!.kind)).toEqual(["session", "text"]);
    expect(((await (await get("/api/attempts/1/log?from=2")).json()) as { lines: unknown[] }).lines).toEqual([]);
  });

  it("stops a running agent and refuses to stop one that is not running", async () => {
    expect(await (await post("/api/attempts/1/stop", { note: "wrong file" })).json()).toEqual({ stopped: true });
    const again = await post("/api/attempts/1/stop", {});
    expect(again.status).toBe(200);
    updateAttempt(db, 1 as never, { state: "stopped" });
    expect((await post("/api/attempts/1/stop", {})).status).toBe(409);
  });

  it("answers gates, raises andon, and changes settings", async () => {
    expect(await (await post("/api/gates/1/answer", { answer: "land" })).json()).toMatchObject({ state: "answered", answer: "land" });
    expect((await post("/api/gates/1/answer", { answer: "land" })).status).toBe(400);
    expect(await (await post("/api/projects/orders/andon", { reason: "bad deploy" })).json()).toMatchObject({ andonReason: "bad deploy" });
    await post("/api/settings", { scope: "project", id: "orders", key: "project.max_in_flight", value: 1 });
    expect(await (await get("/api/settings?project=orders")).json()).toMatchObject({ "project.max_in_flight": { value: 1, source: "project" } });
  });

  it("dismisses a gate, which leaves the bell, and refuses to dismiss it twice", async () => {
    const id = addGate(db, { projectId: "orders" as never, kind: "planner", question: "Postgres or SQLite?", options: [] });
    expect(await (await post(`/api/gates/${id}/dismiss`, {})).json()).toMatchObject({ id, state: "cancelled" });
    const inbox = (await (await get("/api/inbox")).json()) as { waiting: { gate?: { id: number } }[] };
    expect(inbox.waiting.some((w) => w.gate?.id === id)).toBe(false);
    expect((await post(`/api/gates/${id}/dismiss`, {})).status).toBe(400);
  });

  it("sets, changes and clears a project's target branch per repo, refusing a branch the remote lacks", async () => {
    const work = mkdtempSync(join(tmpdir(), "yagura-target-api-"));
    await git(["init", "--quiet", "-b", "master"], { cwd: work });
    await commitAll(work, "init", { name: "t", email: "t@t" }).catch(() => false);
    writeFileSync(join(work, "f"), "x\n");
    await commitAll(work, "f", { name: "t", email: "t@t" });
    await git(["branch", "release"], { cwd: work });
    addRepo(db, { id: "lib", url: work, defaultBranch: "master" });
    addProject(db, { id: "two", name: "Two", goal: "g", predicate: "p", repos: ["lib" as RepoId] });
    const targets = async () =>
      ((await (await get("/api/projects/two")).json()) as { repos: { id: string; target: string | null }[] }).repos.map((r) => [r.id, r.target]);

    expect((await post("/api/projects/two/options", { targets: { lib: "release" } })).status).toBe(200);
    expect(await targets()).toEqual([["lib", "release"]]);

    const refused = await post("/api/projects/two/options", { merge: "auto", targets: { lib: "gone" } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/repo lib has no branch gone/);
    expect(await targets()).toEqual([["lib", "release"]]);
    expect(await (await get("/api/projects/two")).json()).toMatchObject({ project: { mergePolicy: "human" } });

    expect((await post("/api/projects/two/options", { targets: { testbed: "release" } })).status).toBe(400);
    expect((await post("/api/projects/two/options", { targets: { lib: null } })).status).toBe(200);
    expect(await targets()).toEqual([["lib", null]]);
  });

  it("changes a project's own options, and records a change of merge policy", async () => {
    await post("/api/environments", { id: "dev", provider: "local-process", capacity: 1 });
    const changed = await post("/api/projects/orders/options", { merge: "auto", environmentId: "dev", standing: true, refs: ["testbed#5", "gitlab#7"] });
    expect(await changed.json()).toMatchObject({ project: { mergePolicy: "auto", environmentId: "dev", standing: true, refs: ["testbed#5", "gitlab#7"] } });
    const events = db.prepare("SELECT data_json FROM events WHERE type = 'project.merge_policy'").all() as { data_json: string }[];
    expect(events.map((e) => JSON.parse(e.data_json))).toEqual([{ from: "human", to: "auto" }]);

    await post("/api/projects/orders/options", { merge: "auto" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'project.merge_policy'").get()).toEqual({ n: 1 });

    expect((await post("/api/projects/orders/options", { merge: "whenever" })).status).toBe(400);
    expect((await post("/api/projects/orders/options", { environmentId: "nowhere" })).status).toBe(400);
    expect(await (await post("/api/projects/orders/options", { environmentId: null })).json()).toMatchObject({ project: { environmentId: null } });
  });

  it("changes how a repo lands, but not while a unit has an open pull request", async () => {
    const changed = await post("/api/repos/testbed/options", { route: "gh" });
    expect(await changed.json()).toMatchObject({ repo: { forge: "gh" } });

    const unit = (db.prepare("SELECT id FROM units WHERE project_id = 'orders' ORDER BY id LIMIT 1").get() as { id: number }).id;
    saveMergeRequest(db, {
      unitId: unit as never,
      forge: "gh",
      forgeRepo: "acme/tb",
      number: 7,
      url: "https://github.com/acme/tb/pull/7",
      branch: "b",
      headSha: "a" as never,
      baseSha: "c" as never,
    });
    const refused = await post("/api/repos/testbed/options", { route: "push" });
    expect(refused.status).toBe(409);
    expect((await refused.json()) as { error: string }).toMatchObject({ error: expect.stringContaining("orders U1") });

    expect((await post("/api/repos/testbed/options", { route: "svn" })).status).toBe(400);
    expect((await post("/api/repos/testbed/options", { url: "  " })).status).toBe(400);
  });

  it("moves a repo to a new address only after checking it, copying its history, and finding no unit in flight", async () => {
    const seed = join(boot.home, "seed");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, "README.md"), "kame\n");
    await git(["init", "--quiet", "-b", "main"], { cwd: seed });
    await commitAll(seed, "init", { name: "t", email: "t@localhost" });
    const origin = join(boot.home, "kame.git");
    await git(["clone", "--quiet", "--bare", seed, origin]);
    await post("/api/repos", { source: origin, land: "push" });
    const target = join(boot.home, "github.git");
    await git(["init", "--quiet", "--bare", "-b", "main", target]);

    const plan = await post("/api/repos/kame/move-check", { url: target });
    expect(await plan.json()).toMatchObject({ remote: "empty", commits: 1, blockers: [] });
    expect((await (await post("/api/repos/kame/move-check", { url: join(boot.home, "nowhere.git") })).json()) as { blockers: string[] }).toMatchObject({
      blockers: [expect.stringMatching(/cannot read/)],
    });

    addProject(db, { id: "kame", name: "kame", goal: "g", predicate: "p", repos: ["kame" as RepoId] });
    const unit = addUnit(db, {
      projectId: "kame" as ProjectId,
      type: "work",
      repoId: "kame" as RepoId,
      goal: "x",
      acceptance: ["y"],
      timeboxSeconds: 60,
      maxAttempts: 1,
    });
    transitionUnit(db, unit.id, "building");
    const refused = await post("/api/repos/kame/options", { url: target });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining("kame U1"), plan: { blockers: [expect.any(String)] } });

    transitionUnit(db, unit.id, "stuck");
    const moved = await post("/api/repos/kame/options", { url: target });
    expect(await moved.json()).toMatchObject({ repo: { url: target } });
    expect(await git(["rev-parse", "main"], { gitDir: target })).toBe(await git(["rev-parse", "main"], { gitDir: origin }));
  });

  it("renames a unit and refuses an empty or over-long title", async () => {
    expect(await (await post("/api/projects/orders/units/1/title", { title: " Create orders " })).json()).toMatchObject({ seq: 1, title: "Create orders" });
    expect((await post("/api/projects/orders/units/1/title", { title: "" })).status).toBe(400);
    expect((await post("/api/projects/orders/units/1/title", { title: "x".repeat(101) })).status).toBe(400);
    expect((await post("/api/projects/orders/units/1/title", {})).status).toBe(400);
  });

  it("asks for a release tag on a unit, and refuses a name that is not one", async () => {
    expect(await (await post("/api/projects/orders/units/1/tag", { tag: "v1.2.0" })).json()).toMatchObject({ seq: 1, tag: "v1.2.0", tagPushedAt: null });
    expect((await post("/api/projects/orders/units/1/tag", { tag: "-f" })).status).toBe(400);
    expect(await (await post("/api/projects/orders/units/1/tag", { tag: null })).json()).toMatchObject({ tag: null });
  });

  it("adds up finished units' files and deletes them when asked", async () => {
    const attempt = 1 as AttemptId;
    const run = Number(
      db
        .prepare(
          "INSERT INTO evidence_runs (attempt_id, at, sha, label, command, exit_code, duration_ms, created_at) VALUES (1, 'head', 'x', 'shots', 'true', 0, 1, 't')",
        )
        .run().lastInsertRowid,
    );
    putArtifact(db, boot, {
      projectId: project,
      attemptId: attempt,
      kind: "file",
      label: "shots@head home.png",
      data: Buffer.from("picture"),
      evidenceRunId: run,
    });
    const usage = async () => ((await (await get("/api/evidence/usage")).json()) as { finished: unknown }).finished;
    expect(await usage()).toEqual({ bytes: 0, files: 0, units: 0 });
    transitionUnit(db, 1 as UnitId, "dropped");
    expect(await usage()).toEqual({ bytes: 7, files: 1, units: 1 });
    const cleaned = await app.request("/api/evidence/clean-up", { method: "POST", headers: { authorization: "Bearer secret" } });
    expect(await cleaned.json()).toEqual({ files: 1, bytes: 7 });
    const after = (await (await get(`/api/evidence/${run}`)).json()) as { run: { filesDeleted: number }; artifacts: unknown[] };
    expect([after.run.filesDeleted, after.artifacts]).toEqual([1, []]);
  });

  it("reports what yagura has spent, in total and today", async () => {
    db.prepare("UPDATE attempts SET cost_usd = 1.25, started_at = ?").run(new Date().toISOString());
    const cost = (await (await get("/api/cost")).json()) as Record<string, number>;
    expect(Object.keys(cost).sort()).toEqual(["agents", "doctor", "reviews", "today", "total", "watchman", "week"]);
    expect(cost.total).toBeGreaterThanOrEqual(1.25);
    expect(cost.today).toBeCloseTo(cost.total);
  });

  it("closing a conversation stops the reply in progress", async () => {
    const thread = createThread(db, { title: "Stuck" });
    const human = addMessage(db, { threadId: thread.id, role: "human", body: "hi" });
    beginTurn(db, thread.id, human.id, "/nowhere/turn.jsonl");
    expect(runningTurn(db, thread.id)).not.toBeNull();
    expect(await (await post(`/api/threads/${thread.id}/state`, { state: "closed" })).json()).toMatchObject({ state: "closed" });
    expect(runningTurn(db, thread.id)).toBeNull();
  });

  it("closes and reopens a conversation", async () => {
    const thread = createThread(db, { title: "Copy button" });
    expect(await (await post(`/api/threads/${thread.id}/state`, { state: "closed" })).json()).toMatchObject({ state: "closed" });
    expect(await (await post(`/api/threads/${thread.id}/state`, { state: "open" })).json()).toMatchObject({ state: "open" });
    expect((await post(`/api/threads/${thread.id}/state`, { state: "archived" })).status).toBe(400);
    expect((await post("/api/threads/999/state", { state: "closed" })).status).toBeGreaterThanOrEqual(400);
  });

  it("lists what waits for an answer with each gate's deadline, and what was resolved", async () => {
    const planner = addGate(db, {
      projectId: project,
      kind: "planner",
      question: "SQLite or Postgres?",
      options: ["sqlite", "postgres"],
      defaultOption: "sqlite",
    });
    const inbox = (await (await get("/api/inbox")).json()) as { waiting: { gate?: { id: number; deadline: string | null } }[]; resolved: unknown[] };
    const deadlines = Object.fromEntries(inbox.waiting.filter((w) => w.gate).map((w) => [w.gate!.id, w.gate!.deadline]));
    expect(deadlines[1]).toBeNull();
    expect(Date.parse(deadlines[planner]!) - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect(inbox.resolved).toEqual([]);
    await post(`/api/gates/${planner}/answer`, { answer: "postgres" });
    expect(((await (await get("/api/inbox")).json()) as { resolved: unknown[] }).resolved).toMatchObject([
      { id: planner, state: "answered", answer: "postgres", kind: "planner", unit: null },
    ]);
  });

  it("hands each unit's pull request to the pages that show its gate, and none to a unit without one", async () => {
    const units = db.prepare("SELECT id, seq FROM units WHERE project_id = 'orders' ORDER BY id").all() as { id: number; seq: number }[];
    const withPr = units[0]!;
    saveMergeRequest(db, {
      unitId: withPr.id as never,
      forge: "glab",
      forgeRepo: "acme/tb",
      number: 9,
      url: "https://gitlab.example/acme/tb/-/merge_requests/9",
      branch: "b",
      headSha: "a" as never,
      baseSha: "c" as never,
    });
    const gate = addGate(db, {
      projectId: project,
      unitId: withPr.id as never,
      kind: "land",
      question: "Merge U?",
      options: ["land", "hold"],
      defaultOption: "hold",
    });
    const inbox = (await (await get("/api/inbox")).json()) as { waiting: { gate?: { id: number }; request?: unknown }[] };
    expect(inbox.waiting.find((w) => w.gate?.id === gate)).toMatchObject({
      request: { url: "https://gitlab.example/acme/tb/-/merge_requests/9", forge: "glab" },
    });
    const detail = (await (await get("/api/projects/orders")).json()) as { units: { id: number; request: unknown }[] };
    expect(detail.units.find((u) => u.id === withPr.id)?.request).toEqual({ url: "https://gitlab.example/acme/tb/-/merge_requests/9", forge: "glab" });
    expect(detail.units.filter((u) => u.id !== withPr.id).map((u) => u.request)).not.toContainEqual(expect.anything());
  });

  it("serves a run's evidence files as images or plain text only, sandboxed", async () => {
    const attemptId = (db.prepare("SELECT id FROM attempts").get() as { id: number }).id as AttemptId;
    const runId = Number(
      db
        .prepare(
          "INSERT INTO evidence_runs (attempt_id, at, sha, label, command, exit_code, timed_out, tampered, duration_ms, created_at) VALUES (?, 'head', 'abc', 'ui', 'sh s.sh', 0, 0, 0, 12, 't')",
        )
        .run(attemptId).lastInsertRowid,
    );
    const put = (kind: string, label: string, data: string) =>
      putArtifact(db, boot, { projectId: project, attemptId, kind, label, data: Buffer.from(data), evidenceRunId: runId });
    put("stdout", "ui@head stdout", "ok\n");
    put("file", "ui@head shots/home.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const page = put("file", "ui@head report.html", "<script>alert(1)</script>");

    expect(await (await get(`/api/evidence/${runId}`)).json()).toMatchObject({
      run: { id: runId, label: "ui", at: "head", exitCode: 0 },
      artifacts: [
        { kind: "stdout", name: "stdout", contentType: "text/plain; charset=utf-8" },
        { kind: "file", name: "shots/home.svg", contentType: "image/svg+xml" },
        { kind: "file", name: "report.html", contentType: "text/plain; charset=utf-8" },
      ],
    });
    const html = await get(`/api/artifacts/${page}?download=1`);
    expect(
      Object.fromEntries(["content-type", "content-security-policy", "x-content-type-options", "content-disposition"].map((h) => [h, html.headers.get(h)])),
    ).toEqual({
      "content-type": "text/plain; charset=utf-8",
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "content-disposition": 'attachment; filename="report.html"',
    });
    expect(await (await get(`/api/attempts/${attemptId}/diff`)).json()).toEqual({ base: null, head: null, text: null, truncated: false });
  });

  it("registers an existing repo and lists repos with their projects and landing queue", async () => {
    const seed = join(boot.home, "seed");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, "README.md"), "billing\n");
    await git(["init", "--quiet", "-b", "main"], { cwd: seed });
    await commitAll(seed, "init", { name: "t", email: "t@localhost" });
    const origin = join(boot.home, "Billing.git");
    await git(["clone", "--quiet", "--bare", seed, origin]);

    expect(await (await get(`/api/repos/suggest-id?source=${encodeURIComponent(origin)}`)).json()).toEqual({ id: "billing" });
    const created = await post("/api/repos", { source: origin });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      repo: { id: "billing", url: origin, defaultBranch: "main" },
      trunk: expect.stringMatching(/^[0-9a-f]{40}$/),
      route: { text: "lands by pushing to main", confirmed: true },
    });
    const unknown = await post("/api/repos", { source: "git@git.example.com:team/x.git" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ needsRoute: true, error: expect.stringMatching(/cannot tell how git@git.example.com:team\/x.git lands/) });
    expect((await post("/api/repos", { source: origin, id: "billing-2" })).status).toBe(409);
    expect(await (await post("/api/repos", { source: join(boot.home, "nowhere") })).json()).toMatchObject({ error: expect.stringMatching(/cannot read/) });

    const repos = (await (await get("/api/repos")).json()) as { repo: { id: string } }[];
    expect(repos.map((r) => r.repo.id)).toEqual(["billing", "testbed"]);
    expect(repos[1]).toMatchObject({ trunk: null, projects: [{ id: "orders", state: "active" }], landingQueue: [], landedCount: 0 });
  });

  it("creates a project from a goal, repos, and an environment, defaulting to human merge approval", async () => {
    await post("/api/environments", { id: "dev", provider: "local-process", capacity: 1 });
    const body = { goal: "Move billing to the new rate API", predicate: "billing reads rates from the new API", repos: ["testbed"], environment: "dev" };
    expect(await (await post("/api/projects", { ...body, environment: undefined })).json()).toEqual({ error: "pick the environment this project runs in" });
    expect(await (await post("/api/projects", { ...body, repos: [] })).json()).toEqual({ error: "pick at least one repo this project may change" });
    expect(await (await post("/api/projects", { ...body, repos: ["nope"] })).json()).toMatchObject({ error: expect.stringContaining("nope") });
    const created = await post("/api/projects", { ...body, issues: ["gitlab#9"], references: ["testbed"] });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      project: { id: "move-billing-to-the-new-rate-api", mergePolicy: "human", environmentId: "dev", refs: ["gitlab#9"] },
    });
    const detail = (await (await get("/api/projects/move-billing-to-the-new-rate-api")).json()) as { repos: { id: string }[] };
    expect(detail.repos.map((r) => r.id)).toEqual(["testbed"]);
    expect((await post("/api/projects", { ...body, id: "move-billing-to-the-new-rate-api" })).status).toBe(409);
    const auto = await post("/api/projects", { ...body, id: "billing-auto", merge: "auto" });
    expect(await auto.json()).toMatchObject({ project: { mergePolicy: "auto" } });
  });

  it("creates a project that stays open unless it is given a done-when and asked to close itself", async () => {
    await post("/api/environments", { id: "dev", provider: "local-process", capacity: 1 });
    const body = { goal: "Keep the docs fresh", repos: ["testbed"], environment: "dev" };
    expect(await (await post("/api/projects", { ...body, id: "open-ended" })).json()).toMatchObject({ project: { standing: true } });
    expect(await (await post("/api/projects", { ...body, id: "finite", predicate: "docs match the code" })).json()).toMatchObject({
      project: { standing: false },
    });
  });

  it("creates and edits environments and shows who holds and waits for their slots", async () => {
    expect((await post("/api/environments", { id: "dev", provider: "docker-compose", capacity: 2 })).status).toBe(400);
    expect(await (await post("/api/environments", { id: "dev", provider: "local-process", capacity: -1 })).json()).toEqual({
      error: "capacity must be a whole number, 0 or more",
    });
    const created = await post("/api/environments", { id: "dev", provider: "local-process", capacity: 1 });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ environment: { id: "dev", name: "dev", capacity: 1 }, implemented: true, active: [], queued: [] });
    expect((await post("/api/environments", { id: "dev", provider: "local-process", capacity: 1 })).status).toBe(409);

    const attemptId = (db.prepare("SELECT id FROM attempts").get() as { id: number }).id;
    db.prepare("INSERT INTO leases (environment_id, attempt_id, slot, state, requested_at, granted_at) VALUES ('dev', ?, 'slot-1', 'active', 't1', 't2')").run(
      attemptId,
    );
    db.prepare("INSERT INTO leases (environment_id, attempt_id, state, requested_at) VALUES ('dev', ?, 'queued', 't3')").run(attemptId);
    db.prepare("UPDATE projects SET environment_id = 'dev' WHERE id = 'orders'").run();
    const unit = { projectId: "orders", seq: 1, type: "work", title: "Implement create" };
    expect(await (await post("/api/environments/dev", { name: "Dev box", capacity: 3 })).json()).toMatchObject({
      environment: { name: "Dev box", capacity: 3 },
      active: [{ attemptId, slot: "slot-1", since: "t2", unit }],
      queued: [{ attemptId, since: "t3", unit }],
      projects: [{ id: "orders", state: "active" }],
    });
    expect(await (await post("/api/environments/dev", { capacity: 1.5 })).json()).toEqual({ error: "capacity must be a whole number, 0 or more" });
    expect((await (await get("/api/environments")).json()) as unknown[]).toHaveLength(1);
  });

  it("edits an environment's values, adds a preset, and saves and applies a template", async () => {
    await post("/api/environments", { id: "box", provider: "local-process", capacity: 1 });
    await post("/api/environments/box/values", { name: "REDIS_URL", value: "redis://hostname:6379", note: "redis from this box" });
    expect(await (await post("/api/environments/box/values", { name: "yagura_x", value: "v" })).json()).toEqual({
      error: "yagura_x: names are UPPER_CASE letters, digits, and _",
    });
    expect(await (await post("/api/environments/box/presets/registry", {})).json()).toEqual({ added: ["REGISTRY_PUSH", "REGISTRY_PULL"], skipped: [] });
    expect(await (await post("/api/environments/box/presets/registry", {})).json()).toEqual({ added: [], skipped: ["REGISTRY_PUSH", "REGISTRY_PULL"] });
    await post("/api/environments/box/answers", { answers: { other: "deps in cluster" } });
    await post("/api/environments/box/values/REGISTRY_PULL/delete", {});
    const detail = (await (await get("/api/environments/box")).json()) as {
      values: { name: string; source: string }[];
      environment: { answers: { other: string } };
      keep: unknown;
      presets: unknown[];
    };
    expect(detail.values.map((v) => [v.name, v.source])).toEqual([
      ["REDIS_URL", "you"],
      ["REGISTRY_PUSH", "registry"],
    ]);
    expect(detail).toMatchObject({
      environment: { answers: { other: "deps in cluster" } },
      keep: { policy: { value: "never", source: "default" }, hours: { value: 2 } },
    });
    expect(detail.presets.length).toBeGreaterThan(3);

    expect((await post("/api/environments/box/template", { name: "box-shape", ask: ["REDIS_URL"] })).status).toBe(201);
    expect(((await (await get("/api/templates")).json()) as { template: { name: string } }[]).map((t) => t.template.name)).toEqual(["box-shape"]);
    expect(await (await post("/api/templates/box-shape/apply", { id: "box2" })).json()).toEqual({ error: "template box-shape needs a value for REDIS_URL" });
    const applied = await post("/api/templates/box-shape/apply", { id: "box2", answers: { REDIS_URL: "redis://box2:6379" } });
    expect(applied.status).toBe(201);
    expect(await applied.json()).toMatchObject({ environmentId: "box2" });
  });

  it("describes settings with live cap counts, and clears, exports, and imports them", async () => {
    await post("/api/settings", { scope: "global", key: "max_parallel_agents", value: 6 });
    const overview = (await (await get("/api/settings/overview")).json()) as { settings: { key: string }[]; caps: unknown };
    expect(overview.settings.find((s) => s.key === "max_parallel_agents")).toMatchObject({ value: 6, source: "global", default: 4 });
    expect(overview.caps).toEqual({
      max_parallel_agents: { running: 1, limit: 6 },
      max_parallel_per_harness: { limit: 4, byHarness: { claude: 1 } },
      "project.max_in_flight": [{ id: "orders", running: 1, limit: 3 }],
    });
    const exported = await get("/api/settings/export");
    expect(exported.headers.get("content-type")).toMatch(/yaml/);
    expect(await exported.text()).toBe("global:\n  max_parallel_agents: 6\n");
    expect(await (await post("/api/settings/clear", { scope: "global", key: "max_parallel_agents" })).json()).toEqual({ cleared: true });
    expect(await (await post("/api/settings/import", { yaml: "global:\n  max_attempts: 0\n" })).json()).toEqual({
      error: "global.max_attempts: Number must be greater than 0",
    });
    expect(await (await post("/api/settings/import", { yaml: "global:\n  max_attempts: 4\n" })).json()).toEqual({ applied: 1 });
    expect(await (await post("/api/settings", { scope: "global", key: "max_attempts", value: "lots" })).json()).toEqual({
      error: "Expected number, received string",
    });

    expect(await (await post("/api/settings", { scope: "repo", id: "testbed", key: "timebox.plan_seconds", value: 60 })).json()).toEqual({
      error: "timebox.plan_seconds cannot be set per repo; it can be set globally or per project",
    });
    await post("/api/settings", { scope: "repo", id: "testbed", key: "max_attempts", value: 5 });
    const repo = (await (await get("/api/settings/overview?scope=repo&id=testbed")).json()) as { settings: { key: string; value: unknown; source: string }[] };
    expect(repo.settings.find((s) => s.key === "max_attempts")).toMatchObject({ value: 5, source: "repo" });
    expect(repo.settings.find((s) => s.key === "timebox.work_seconds")).toMatchObject({ source: "default" });
    expect(repo.settings.some((s) => s.key === "timebox.plan_seconds")).toBe(false);
  });

  it("searches handoffs and traces issue refs", async () => {
    expect(await (await get("/api/search?q=PaymentService")).json()).toMatchObject([{ kind: "handoff", attemptId: 1, projectId: "orders" }]);
    expect(await (await get("/api/trace/gitlab%237")).json()).toMatchObject({ projects: [{ id: "orders" }], units: [{ unit: { seq: 1 } }] });
  });

  it("streams events as they happen", async () => {
    const res = await get("/api/stream?since=0");
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("gate.opened")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).toMatch(/event: yagura\ndata: .*"type":"project.created"/);
  });
});

describe("find API", () => {
  it("finds units, decisions, and messages by words, a unit by its commit, and caps hits per kind for the drop-down", async () => {
    const thread = createThread(db, { title: "orders talk" });
    const said = addMessage(db, { threadId: thread.id, role: "human", body: "please make the discount rounding exact" });
    const reply = addMessage(db, { threadId: thread.id, role: "watchman", body: "Recorded." });
    addDecision(db, { threadId: thread.id, text: "Discounts round half up to the cent", sourceMessageId: reply.id });
    const find = async (q: string, per = 0) =>
      (await (await get(`/api/find?q=${encodeURIComponent(q)}&per=${per}`)).json()) as {
        total: number;
        counts: Record<string, number>;
        hits: { kind: string; ref: string; href: string; text: string }[];
      };
    const r = await find("discount round");
    expect(r.counts).toEqual({ decision: 1, message: 1 });
    expect(r.hits.map((h) => [h.kind, h.href])).toEqual([
      ["decision", `/talk/${thread.id}?m=${reply.id}`],
      ["message", `/talk/${thread.id}?m=${said.id}`],
    ]);
    expect((await find("discount", 1)).hits.length).toBe(2);
    expect((await find("")).total).toBe(0);
    expect((await find("100%_off")).total).toBe(0);
    expect((await find("Implement create")).hits).toEqual([expect.objectContaining({ kind: "unit", ref: "orders/U1", href: "/p/orders/u/1" })]);
    expect((await find("gitlab#7")).hits.map((h) => h.ref)).toEqual(["orders/U1", "orders"]);
  });
});

describe("watchman API", () => {
  const fakeAgent = new URL("../../../packages/core/src/harness/fixtures/fake-agent.mjs", import.meta.url).pathname;
  const auth = { authorization: "Bearer secret", "content-type": "application/json" };

  it("traces a dashboard turn to the debug log, and a message queued behind it", async () => {
    const lines: string[] = [];
    const bin = join(boot.home, "silent-claude");
    writeFileSync(bin, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    setSetting(db, "global", "", "harness.claude.bin", bin);
    setSetting(db, "global", "", "timebox.watchman_seconds", 2);
    const talkApp = createApp({ db, boot, token: "secret", adapters: { claude: claudeAdapter } });
    setDebug((l) => lines.push(l));
    try {
      const started = await talkApp.request("/api/threads", { method: "POST", headers: auth, body: JSON.stringify({ message: "zebra-one" }) });
      const { thread } = (await started.json()) as { thread: { id: number } };
      await talkApp.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ message: "zebra-two" }) });
      await expect.poll(() => lines.join("\n"), { timeout: 10_000 }).toMatch(/turn failed/);
      const all = lines.join("\n");
      expect(all).toMatch(new RegExp(`watchman thread ${thread.id}: message 1 starting: harness claude`));
      expect(all).toMatch(/agent process started, pid \d+; log /);
      expect(all).toMatch(/message 2 queued: turn \d+ \(message 1, pid \d+/);
      expect(all).toMatch(/timed out after 2 s/);
      expect(all).not.toContain("zebra");
    } finally {
      setDebug(null);
    }
  }, 20_000);

  it("starts a thread, answers it through the watchman, and applies the proposal on Go", async () => {
    process.env.FAKE_MODE = "engine";
    const talkApp = createApp({
      db,
      boot,
      token: "secret",
      adapters: {
        claude: {
          id: "claude",
          canResume: true,
          command: (run) => ({ argv: [process.execPath, fakeAgent, ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
          parse: parseClaudeLine,
        },
      },
    });
    const started = await talkApp.request("/api/threads", { method: "POST", headers: auth, body: JSON.stringify({ message: "prototype a chain" }) });
    expect(started.status).toBe(202);
    const { thread } = (await started.json()) as { thread: { id: number } };
    const again = await talkApp.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ message: "and?" }) });
    expect(again.status).toBe(202);
    const queued = (await again.json()) as { queued: number[]; messages: { id: number; role: string; body: string }[] };
    expect(queued.messages.map((m) => [m.role, m.body])).toEqual([
      ["human", "prototype a chain"],
      ["human", "and?"],
    ]);
    expect(queued.queued).toEqual([2]);

    let view: {
      busy: boolean;
      messages: { id: number; role: string; body: string }[];
      proposals: { id: number; state: string }[];
      session: { contextPeak: number; rollAt: number } | null;
      sessionStarts: number[];
    };
    do {
      await new Promise((r) => setTimeout(r, 50));
      view = (await (await talkApp.request(`/api/threads/${thread.id}`, { headers: auth })).json()) as typeof view;
    } while (view.busy);
    expect(view.messages.map((m) => m.role)).toEqual(["human", "human", "watchman", "watchman"]);
    expect(view.proposals.map((p) => p.state)).toEqual(["pending"]);
    expect(readFileSync(layout(boot).turnBrief(thread.id, 2), "utf8")).toContain("and?");
    const calls = (await (await talkApp.request(`/api/messages/${view.messages[1]!.id}/calls`, { headers: auth })).json()) as {
      calls: { name: string; outcome: string }[];
      running: boolean;
    };
    expect(calls.running).toBe(false);
    expect(calls.calls.every((c) => c.outcome === "ok")).toBe(true);
    expect((await (await talkApp.request(`/api/threads/${thread.id}/live-calls`, { headers: auth })).json()) as { running: boolean }).toEqual({
      calls: [],
      running: false,
    });

    const applied = await talkApp.request(`/api/proposals/${view.proposals[0]!.id}/apply`, { method: "POST", headers: auth });
    expect(((await applied.json()) as { result: { projects: string[] } }).result.projects).toEqual(["proto-a", "proto-b"]);
    const origin = async (id: string) =>
      ((await (await talkApp.request(`/api/projects/${id}`, { headers: auth })).json()) as { originThreadId: number | null }).originThreadId;
    expect(await origin("proto-a")).toBe(thread.id);
    const found = (await (await talkApp.request("/api/search?q=prototype", { headers: auth })).json()) as { kind: string; messageId?: number }[];
    expect(found).toEqual([expect.objectContaining({ kind: "message", messageId: 1 })]);

    expect(view.session).toMatchObject({ rollAt: 150000 });
    expect(view.sessionStarts).toEqual([1]);
    const cleared = await talkApp.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ message: "/clear" }) });
    expect(cleared.status).toBe(200);
    view = (await cleared.json()) as typeof view;
    expect(view.session).toBeNull();
    expect(view.messages.at(-1)).toMatchObject({ role: "system", body: expect.stringMatching(/^New session/) });
    expect(view.messages.filter((m) => m.role === "human").map((m) => m.body)).toEqual(["prototype a chain", "and?"]);
    expect((await talkApp.request(`/api/threads/${thread.id}/clear`, { method: "POST", headers: auth })).status).toBe(200);
  });

  it("finds a project's mentions through its units, and gives a project no conversation made no origin", async () => {
    addRepo(db, { id: "r", url: "file:///r", defaultBranch: "main" });
    for (const id of ["shop", "shop-two"]) addProject(db, { id, name: id, goal: "g", predicate: "x", repos: ["r" as RepoId] });
    addUnit(db, {
      projectId: "shop" as ProjectId,
      type: "work",
      repoId: "r" as RepoId,
      goal: "g",
      acceptance: ["a"],
      timeboxSeconds: 60,
      maxAttempts: 2,
    });
    const thread = createThread(db, { title: "t", autonomy: "propose" });
    addMessage(db, { threadId: thread.id, role: "human", body: "how is @shop/U1 going?" });
    addMessage(db, { threadId: thread.id, role: "human", body: "and @shop-two?" });
    const app = createApp({ db, boot, token: "secret" });
    const hits = (await (await app.request("/api/mentions/shop/messages", { headers: auth })).json()) as { body: string }[];
    expect(hits.map((h) => h.body)).toEqual(["how is @shop/U1 going?"]);
    const closed = createThread(db, { title: "Finished conversation" });
    addMessage(db, { threadId: closed.id, role: "human", body: "done with @shop" });
    expect((await app.request(`/api/threads/${closed.id}/state`, { method: "POST", headers: auth, body: JSON.stringify({ state: "closed" }) })).status).toBe(
      200,
    );
    expect(await (await app.request("/api/projects/shop", { headers: auth })).json()).toMatchObject({
      originThreadId: null,
      threads: [thread.id, closed.id],
      closedThreadIds: [closed.id],
    });
  });

  describe("pasted images", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
    const adapters = {
      claude: {
        id: "claude",
        canResume: true,
        command: (run: { resume?: string | null; prompt: string }) => ({
          argv: [process.execPath, fakeAgent, ...(run.resume ? ["--resume", run.resume] : [])],
          stdin: run.prompt,
        }),
        parse: parseClaudeLine,
      },
    };
    const post = (a: ReturnType<typeof createApp>, path: string, payload: unknown) =>
      a.request(path, { method: "POST", headers: auth, body: JSON.stringify(payload) });
    type View = { thread: { id: number }; messages: { role: string; body: string }[] };

    it("stores a pasted image under the thread and puts its path in the message, on a new thread and on a later message", async () => {
      process.env.FAKE_MODE = "engine";
      const a = createApp({ db, boot, token: "secret", adapters });
      const first = await post(a, "/api/threads", { message: "what is wrong here?", images: [{ type: "image/png", data: png.toString("base64") }] });
      expect(first.status).toBe(202);
      const v1 = (await first.json()) as View;
      const line = v1.messages[0]!.body.split("\n").at(-1)!;
      const path = line.replace(/^\[image attached: (.*)\]$/, "$1");
      expect(path.startsWith(join(boot.home, "threads", String(v1.thread.id), "images") + "/")).toBe(true);
      expect(path.endsWith(".png")).toBe(true);
      expect(readFileSync(path).equals(png)).toBe(true);
      expect(v1.messages[0]!.body.startsWith("what is wrong here?")).toBe(true);

      const second = await post(a, `/api/threads/${v1.thread.id}/messages`, {
        message: "and this one",
        images: [{ type: "image/png", data: png.toString("base64") }],
      });
      expect(second.status).toBe(202);
      const v2 = (await second.json()) as View;
      const path2 = v2.messages
        .filter((m) => m.role === "human")
        .at(-1)!
        .body.match(/\[image attached: (.*)\]/)![1]!;
      expect(path2).not.toBe(path);
      expect(existsSync(path2)).toBe(true);
    });

    it("answers 400 and stores nothing, and starts no thread, for a wrong type or an image over 5 MB", async () => {
      const a = createApp({ db, boot, token: "secret", adapters });
      const before = (db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
      const svg = await post(a, "/api/threads", { message: "x", images: [{ type: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }] });
      expect(svg.status).toBe(400);
      const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
      const huge = await post(a, "/api/threads", { message: "x", images: [{ type: "image/png", data: big.toString("base64") }] });
      expect(huge.status).toBe(400);
      expect(((await huge.json()) as { error: string }).error).toMatch(/5 MB/);
      expect((db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n).toBe(before);

      const thread = createThread(db, { title: "t", autonomy: "propose" });
      const refused = await post(a, `/api/threads/${thread.id}/messages`, {
        message: "x",
        images: [{ type: "image/png", data: Buffer.from("not an image").toString("base64") }],
      });
      expect(refused.status).toBe(400);
      expect(existsSync(join(boot.home, "threads", String(thread.id), "images"))).toBe(false);
      expect(listMessages(db, thread.id)).toEqual([]);
    });

    it("accepts an image with no words", async () => {
      process.env.FAKE_MODE = "engine";
      const a = createApp({ db, boot, token: "secret", adapters });
      const r = await post(a, "/api/threads", { message: "", images: [{ type: "image/png", data: png.toString("base64") }] });
      expect(r.status).toBe(202);
      expect(((await r.json()) as View).messages[0]!.body).toMatch(/^\[image attached: .*\.png\]$/);
    });
  });

  describe("cancelling a queued message", () => {
    const fakeAdapters = {
      claude: {
        id: "claude",
        canResume: true,
        command: (run: { resume?: string | null; prompt: string }) => ({
          argv: [process.execPath, fakeAgent, ...(run.resume ? ["--resume", run.resume] : [])],
          stdin: run.prompt,
        }),
        parse: parseClaudeLine,
      },
    };
    const send = (a: ReturnType<typeof createApp>, id: number, message: string) =>
      a.request(`/api/threads/${id}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ message }) });
    const cancel = (a: ReturnType<typeof createApp>, id: number, messageId: number) =>
      a.request(`/api/threads/${id}/messages/${messageId}`, { method: "DELETE", headers: auth });

    it("removes a queued message so no turn ever reads it, and keeps the others in order", async () => {
      process.env.FAKE_MODE = "engine";
      const ctx = { db, boot, adapters: fakeAdapters, cli: [] };
      const a = createApp({ db, boot, token: "secret", adapters: fakeAdapters });
      const thread = createThread(db, { title: "t", autonomy: "propose" });
      const first = addMessage(db, { threadId: thread.id, role: "human", body: "first question" });
      const turn = beginTurn(db, thread.id, first.id, join(boot.home, "first.jsonl"));
      const keepA = ((await (await send(a, thread.id, "keep alpha")).json()) as { queued: number[] }).queued;
      const gone = await (await send(a, thread.id, "cancel me zulu")).json();
      const queuedIds = (gone as { queued: number[] }).queued;
      expect(keepA).toHaveLength(1);
      expect(queuedIds).toHaveLength(2);
      await send(a, thread.id, "keep omega");

      const res = await cancel(a, thread.id, queuedIds[1]!);
      expect(res.status).toBe(200);
      const view = (await res.json()) as { queued: number[]; messages: { id: number; body: string }[] };
      expect(view.messages.map((m) => m.body)).toEqual(["first question", "keep alpha", "keep omega"]);
      expect(view.queued).toEqual([keepA[0], queuedIds[1]! + 1]);

      endTurn(db, turn, "done");
      await runQueuedTurns(ctx, thread.id);
      const brief = readFileSync(layout(boot).turnBrief(thread.id, queuedIds[1]! + 1), "utf8");
      expect(brief).toContain("keep alpha");
      expect(brief).toContain("keep omega");
      expect(brief).not.toContain("zulu");
      expect(listMessages(db, thread.id).some((m) => m.body.includes("zulu"))).toBe(false);
    });

    it("withdraws the running turn's message, keeps a queued one cancellable, and says when it is too late", async () => {
      const a = createApp({ db, boot, token: "secret", adapters: fakeAdapters });
      const thread = createThread(db, { title: "line one", autonomy: "propose" });
      const first = addMessage(db, { threadId: thread.id, role: "human", body: "line one\nline two" });
      const turn = beginTurn(db, thread.id, first.id, join(boot.home, "w.jsonl"));
      const busy = (await (await send(a, thread.id, "behind it")).json()) as { turnId: number };
      expect(busy.turnId).toBe(turn);
      const withdraw = () => a.request(`/api/watchman-turns/${turn}/withdraw`, { method: "POST", headers: auth });

      const res = await withdraw();
      expect(await res.json()).toEqual({ texts: ["line one\nline two"] });
      const view = (await (await a.request(`/api/threads/${thread.id}`, { headers: auth })).json()) as {
        turnId: number | null;
        queued: number[];
        messages: { id: number; body: string }[];
      };
      expect(view.turnId).toBeNull();
      expect(view.messages.map((m) => m.body)).toEqual(["behind it"]);
      expect(view.queued).toEqual([view.messages[0]!.id]);

      const late = await withdraw();
      expect(late.status).toBe(409);
      expect(((await late.json()) as { error: string }).error).toMatch(/too late/);
      expect((await cancel(a, thread.id, view.queued[0]!)).status).toBe(200);
      expect(listMessages(db, thread.id)).toEqual([]);
    });

    it("refuses a message a turn is already running or has answered", async () => {
      const a = createApp({ db, boot, token: "secret", adapters: fakeAdapters });
      const thread = createThread(db, { title: "t", autonomy: "propose" });
      const running = addMessage(db, { threadId: thread.id, role: "human", body: "in flight" });
      const turn = beginTurn(db, thread.id, running.id, join(boot.home, "r.jsonl"));
      const refusedRunning = await cancel(a, thread.id, running.id);
      expect(refusedRunning.status).toBe(409);
      expect(((await refusedRunning.json()) as { error: string }).error).toMatch(/already/);

      endTurn(db, turn, "done");
      const reply = addMessage(db, { threadId: thread.id, role: "watchman", body: "answer" });
      const refusedAnswered = await cancel(a, thread.id, running.id);
      expect(refusedAnswered.status).toBe(409);
      expect((await cancel(a, thread.id, reply.id)).status).toBe(409);
      expect((await cancel(a, thread.id, 9999)).status).toBe(404);
      expect(listMessages(db, thread.id).map((m) => m.body)).toEqual(["in flight", "answer"]);
    });
  });
});

describe("renaming a project", () => {
  const rename = (name: unknown) => post(`/api/projects/${project}/options`, { name });
  const stored = async () => ((await (await get(`/api/projects/${project}`)).json()) as { project: { id: string; name: string } }).project;

  it("saves the trimmed name and leaves the id alone", async () => {
    expect((await rename("  Order desk  ")).status).toBe(200);
    expect(await stored()).toMatchObject({ id: "orders", name: "Order desk" });
  });

  it("refuses an empty, blank, overlong or non-text name, changing nothing else in the same request", async () => {
    for (const name of ["", "  \t ", "x".repeat(101), 7, null]) {
      const res = await post(`/api/projects/${project}/options`, { name, merge: "auto" });
      expect([name, res.status]).toEqual([name, 400]);
    }
    expect(await stored()).toMatchObject({ name: "Orders", mergePolicy: "human" });
  });

  it("names the project in a mention suggestion while the token stays the id", async () => {
    await rename("Order desk");
    const found = (await (await get("/api/mentions?q=desk")).json()) as { token: string; label: string }[];
    expect(found.find((s) => s.token === "orders")?.label).toBe("project · Order desk · active · ship it");
  });
});
