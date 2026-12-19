#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const {
  Engine,
  addGate,
  addMessage,
  addProject,
  addQuestion,
  addRepo,
  addUnit,
  createThread,
  holdHarness,
  layout,
  linkThreadProject,
  loadBootstrap,
  openStore,
  recordEvent,
  setAndon,
  setThreadReported,
  transitionUnit,
} = await import(pathToFileURL(resolve("packages/core/dist/index.js")));

const failures = [];
function check(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected);
    console.log(`PASS ${label}`);
  } catch (error) {
    failures.push(label);
    console.error(`FAIL ${label}\n${error.message}`);
  }
}

async function waitFor(label, read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const evidence = process.env.YAGURA_EVIDENCE;
assert.ok(evidence, "YAGURA_EVIDENCE is required");
const listener = createServer();
await once(listener.listen(0, "127.0.0.1"), "listening");
const { port } = listener.address();
await new Promise((done) => listener.close(done));
assert.notEqual(port, 7300);

const home = mkdtempSync(join(tmpdir(), "yagura-project-reports-"));
const env = { ...process.env, YAGURA_HOME: home, YAGURA_BIND: "127.0.0.1", YAGURA_PORT: String(port), YAGURA_SKILLS_DIR: join(home, "skills") };
for (const key of [
  "YAGURA_ROLE",
  "YAGURA_ATTEMPT",
  "YAGURA_EVIDENCE_TOKEN",
  "YAGURA_DOCTOR_RUN",
  "YAGURA_DOCTOR_TOKEN",
  "YAGURA_HTTPS_CERT",
  "YAGURA_HTTPS_KEY",
]) {
  delete env[key];
}
let daemon;
let exited;

function request(path, body) {
  const args = ["-fsS", "--noproxy", "*", "--max-time", "2"];
  if (body !== undefined) args.push("-H", "Content-Type: application/json", "-d", JSON.stringify(body));
  return JSON.parse(execFileSync("curl", [...args, `http://127.0.0.1:${port}/api${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

async function start(label) {
  const log = openSync(join(evidence, `${label}.log`), "w");
  try {
    daemon = spawn(process.execPath, ["apps/cli/dist/main.js", "daemon"], { env, stdio: ["ignore", log, log] });
    exited = once(daemon, "exit");
  } finally {
    closeSync(log);
  }
  await waitFor("the isolated daemon", () => {
    try {
      assert.deepEqual(request("/health"), { ok: true, home });
      return true;
    } catch {
      if (daemon.exitCode !== null) throw new Error(`Daemon exited. See ${label}.log.`);
    }
  });
}

async function stop() {
  if (!daemon) return;
  daemon.kill("SIGTERM");
  const [code, signal] = await exited;
  daemon = undefined;
  assert.deepEqual([code, signal], [0, null], "daemon shutdown");
}

function capture(label, value) {
  writeFileSync(join(evidence, `${label}.json`), JSON.stringify(value, null, 2) + "\n");
  return value;
}

try {
  const boot = loadBootstrap(env);
  const db = openStore(layout(boot).db);
  const projectId = "report-proof";
  const otherProject = "other-proof";
  const reason = "Review the stop";
  const origin = join(home, "origin.git");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  addRepo(db, { id: "local", url: origin, defaultBranch: "main" });
  addProject(db, { id: projectId, name: "Report proof", goal: "Verify reports", predicate: "Reports are scoped", repos: ["local"] });
  addProject(db, { id: otherProject, name: "Other proof", goal: "Verify isolation", predicate: "Reports are scoped", repos: ["local"] });
  const unit = (goal) => addUnit(db, { projectId, type: "work", repoId: "local", goal, acceptance: [], timeboxSeconds: 60, maxAttempts: 1 });
  const stuck = unit("Blocked work");
  transitionUnit(db, stuck.id, "building");
  transitionUnit(db, stuck.id, "stuck", { reason: "fixture blocker" });
  transitionUnit(db, unit("Settled work").id, "dropped");
  recordEvent(db, "plan.drain_started", { projectId }, {});
  holdHarness(db, "claude", new Date(Date.now() + 3_600_000).toISOString(), "Offline report proof");

  const threads = ["History", "Watch A", "Watch B", "Watch C"].map((title) => {
    const { id } = createThread(db, { title });
    linkThreadProject(db, id, projectId);
    return id;
  });
  const history = threads[0];
  linkThreadProject(db, history, otherProject);
  setAndon(db, otherProject, reason);
  const legacyBody = "**report-proof is stuck:** U1 blocked and the planner has nothing further to try.";
  const { id: message } = addMessage(db, { threadId: history, role: "system", body: legacyBody });
  const otherBody = `**${otherProject} has stopped (andon):** ${reason}`;
  const { id: otherMessage } = addMessage(db, { threadId: history, role: "system", body: otherBody });
  setThreadReported(db, history, { [projectId]: "stalled:1", [otherProject]: `andon:${reason}` });
  const legacyQuestion = `${projectId} is stuck; report in thread ${history} (message ${message})`;
  const seen = { projectId, kind: "report", options: ["seen"], defaultOption: "seen" };
  const legacy = addGate(db, { ...seen, question: legacyQuestion });
  const completion = addGate(db, { ...seen, question: `${projectId} is done; report in thread ${history} (message 100)` });
  const priorStop = addGate(db, { ...seen, question: `${projectId} has stopped; report in thread ${history} (message 101)` });
  const otherReport = addGate(db, { ...seen, question: `${legacyQuestion} (manual follow-up)` });
  const unitGate = addGate(db, { ...seen, unitId: stuck.id, question: legacyQuestion });
  const leadGate = addGate(db, { projectId, unitId: stuck.id, kind: "lead", question: "Which requirement should change?", options: ["Scope"] });
  const question = addQuestion(db, { threadId: history, text: "Which requirement matters most?", sourceMessageId: null });
  const otherGate = addGate(db, {
    ...seen,
    projectId: otherProject,
    question: `${otherProject} has stopped; report in thread ${history} (message ${otherMessage})`,
  });
  const retained = [completion, priorStop, otherReport, unitGate, leadGate, otherGate];

  const engine = new Engine({ db, boot, adapters: {}, cli: [] }, { projectId, tickMs: 10 });
  for (let tick = 0; tick < 3; tick++) await engine.tick();
  await engine.runUntilIdle();
  db.close();

  const view = (thread) => request(`/threads/${thread}`);
  const bellGates = () =>
    request("/bell")
      .filter((item) => item.kind === "gate")
      .map((item) => ({ ...item.gate, projectId: item.projectId }));
  const project = () => request(`/projects/${projectId}`);
  const projectAction = (action, body) => request(`/projects/${projectId}/${action}`, body);

  for (const label of ["first-start", "second-start"]) {
    await start(label);
    const snapshot = capture(label, { project: project(), conversations: threads.map(view), bell: request("/bell"), gates: request("/gates") });
    const [historic, ...fresh] = snapshot.conversations;
    check(
      `${label} appends no messages to three linked conversations`,
      fresh.map((t) => t.messages.length),
      [0, 0, 0],
    );
    const newGates = snapshot.gates.filter((g) => g.kind === "report" && g.id > otherGate);
    check(
      `${label} creates no new report gates`,
      newGates.map((g) => g.question),
      [],
    );
    const legacyGate = snapshot.gates.find((g) => g.id === legacy);
    check(`${label} answers the legacy report gate`, [legacyGate?.state, legacyGate?.answer], ["answered", "seen"]);
    check(
      `${label} clears only the legacy gate from the bell`,
      snapshot.bell.map((item) => item.id),
      [...retained.map((id) => `gate:${id}`), `blocked:${stuck.id}`],
    );
    check(
      `${label} retains the legacy message`,
      historic.messages.map((m) => [m.id, m.role, m.body]),
      [
        [message, "system", legacyBody],
        [otherMessage, "system", otherBody],
      ],
    );
    check(
      `${label} retains the developer question`,
      historic.questions.map((q) => [q.id, q.text, q.answer]),
      [[question.id, question.text, null]],
    );
    check(
      `${label} project page data shows stuck work`,
      [snapshot.project.project.state, snapshot.project.units.map((u) => [u.state, u.blockedReason])],
      [
        "active",
        [
          ["stuck", "fixture blocker"],
          ["dropped", null],
        ],
      ],
    );
    if (label === "first-start") await stop();
  }

  const reportMessages = (id, verb) => threads.map((thread) => view(thread).messages.filter((m) => m.body.startsWith(`**${id} ${verb}`)));
  const snapshotStops = (id) => ({
    messages: reportMessages(id, "has stopped (andon):"),
    gates: request("/gates").filter((g) => g.projectId === id && g.kind === "report" && g.question.startsWith(`${id} has stopped;`)),
    bell: bellGates().filter((g) => g.projectId === id && g.kind === "report" && g.question.startsWith(`${id} has stopped;`)),
  });
  const otherStop = capture("other-andon", snapshotStops(otherProject));
  check(
    "the other project reports only in the shared conversation",
    otherStop.messages.map((m) => m.length),
    [1, 0, 0, 0],
  );
  check(
    "the existing active stop keeps its original bell gate",
    otherStop.bell.map((g) => g.id),
    [otherGate],
  );

  check("ringing andon sets the project reason", projectAction("andon", { reason }).andonReason, reason);
  const stopHeadline = "**report-proof has stopped (andon):** Review the stop";
  const stopMessage = await waitFor("the andon report", () => view(threads[1]).messages.find((m) => m.body.startsWith(stopHeadline)));
  const stopQuestion = `${projectId} has stopped; report in thread ${threads[1]} (message ${stopMessage.id})`;
  const stopGate = bellGates().find((g) => g.question === stopQuestion);
  await waitFor("the first stop gate in each conversation", () => snapshotStops(projectId).bell.length >= threads.length + 1);
  const firstStop = capture("andon-open", snapshotStops(projectId));
  check("andon opens a seen report gate", [stopMessage.role, stopGate?.kind, stopGate?.options], ["system", "report", ["seen"]]);
  check("clearing andon removes the project reason", projectAction("andon", { reason: null }).andonReason, null);
  const cleared = capture("andon-cleared", { bell: request("/bell"), gates: request("/gates"), messages: view(threads[1]).messages });
  const stopGateIds = [priorStop, stopGate?.id];
  check(
    "clearing the andon answers the seeded and new stop gates",
    stopGateIds.map((id) => {
      const gate = cleared.gates.find((g) => g.id === id);
      return [gate?.state, gate?.answer];
    }),
    [
      ["answered", "seen"],
      ["answered", "seen"],
    ],
  );
  check(
    "clearing the andon removes both stop gates from the bell",
    cleared.bell.filter((item) => item.kind === "gate" && stopGateIds.includes(item.gate.id)).map((item) => item.id),
    [],
  );
  check("the andon report stays readable", cleared.messages.find((m) => m.id === stopMessage.id)?.body, stopMessage.body);

  check("ringing the same andon again sets the project reason", projectAction("andon", { reason }).andonReason, reason);
  await stop();
  const reopened = openStore(layout(boot).db);
  try {
    const resumed = new Engine({ db: reopened, boot, adapters: {}, cli: [] }, { projectId, tickMs: 10 });
    for (let tick = 0; tick < 3; tick++) await resumed.tick();
    await resumed.runUntilIdle();
  } finally {
    reopened.close();
  }
  await start("andon-rerung-daemon");
  const secondStop = capture("andon-rerung", snapshotStops(projectId));
  check(
    "the same reason delivers exactly two stop reports per conversation",
    secondStop.messages.map((m) => m.length),
    [2, 2, 2, 2],
  );
  check(
    "each second stop is a fresh system message with the same reason",
    secondStop.messages.map(([first, second]) => [first, second?.id > first?.id, second?.role, second?.body.split("\n")[0]]),
    firstStop.messages.map(([first]) => [first, true, "system", stopHeadline]),
  );
  check(
    "each second stop has a fresh open seen gate in the bell",
    secondStop.bell.map((g) => [g.question, g.options, firstStop.gates.some((old) => old.id === g.id)]).sort(),
    secondStop.messages.map(([, second], i) => [`${projectId} has stopped; report in thread ${threads[i]} (message ${second?.id})`, ["seen"], false]).sort(),
  );
  check(
    "the four new bell gates are open",
    secondStop.gates.filter((g) => g.state === "open").map((g) => [g.id, g.options]),
    secondStop.bell.map((g) => [g.id, ["seen"]]).sort(([a], [b]) => a - b),
  );
  check("two stops create eight report gates plus the seeded gate", secondStop.gates.length, 9);
  check("reactivation leaves the other project's messages and gates unchanged", snapshotStops(otherProject), otherStop);

  await stop();
  await start("andon-still-active-daemon");
  await delay(4200);
  check("daemon restart and repeated ticks preserve both stops' messages and gates", capture("andon-restarted", snapshotStops(projectId)), secondStop);
  check("clearing the second andon succeeds", projectAction("andon", { reason: null }).andonReason, null);
  const clearedAgain = capture("andon-cleared-again", snapshotStops(projectId));
  check("clearing the second andon preserves both stops' messages", clearedAgain.messages, secondStop.messages);
  check("clearing the second andon removes its gates from the bell", clearedAgain.bell, []);
  check(
    "clearing the second andon answers its four stop gates as seen",
    clearedAgain.gates.filter((g) => secondStop.bell.some((open) => open.id === g.id)).map((g) => [g.state, g.answer]),
    Array.from({ length: 4 }, () => ["answered", "seen"]),
  );
  check("clearing the second andon leaves the other project's messages and gates unchanged", snapshotStops(otherProject), otherStop);

  check("closing the project succeeds", projectAction("state", { state: "closed" }).project.state, "closed");
  const completed = await waitFor("the completion report", () => view(threads[1]).messages.find((m) => m.body.startsWith("**report-proof is done.**")));
  const completionGate = bellGates().find((g) => g.question === `${projectId} is done; report in thread ${threads[1]} (message ${completed.id})`);
  capture("completion", { message: completed, gate: completionGate });
  check("completion posts a system report and a seen gate", [completed.role, completionGate?.kind, completionGate?.options], ["system", "report", ["seen"]]);

  assert.deepEqual(failures, [], "project report checks failed");
} finally {
  try {
    await stop();
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}
