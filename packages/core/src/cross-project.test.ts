import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { saveAction } from "./actions.js";
import type { RunContext } from "./agent.js";
import { dependencyEdges } from "./chain.js";
import type { Bootstrap } from "./config.js";
import type { EnvironmentId, ProjectId, RepoId } from "./domain.js";
import { Engine } from "./engine.js";
import { setValue } from "./envvalues.js";
import { commitAll, git } from "./git.js";
import type { HarnessAdapter } from "./harness/adapter.js";
import { parseClaudeLine } from "./harness/claude.js";
import { layout } from "./paths.js";
import { applyDelta, PlanDelta } from "./plan.js";
import { applyProposal, validateProposal, ProposalBody } from "./proposal.js";
import { listPublications } from "./publish.js";
import { readiness } from "./schedule.js";
import { generateStatus } from "./status.js";
import {
  addEnvironment,
  addProject,
  addRepo,
  createAttempt,
  getUnit,
  getUnitBySeq,
  openStore,
  setMergePolicy,
  setProjectEnvironment,
  setProjectState,
  transitionUnit,
  updateAttempt,
  type Db,
} from "./store.js";
import { addProposal, createThread, linkThreadProject } from "./threads.js";

const fixtures = (f: string) => fileURLToPath(new URL(`./harness/fixtures/${f}`, import.meta.url));
const fake: HarnessAdapter = {
  id: "claude",
  canResume: true,
  command: (run) => ({ argv: [process.execPath, fixtures("fake-agent.mjs"), ...(run.resume ? ["--resume", run.resume] : [])], stdin: run.prompt }),
  parse: parseClaudeLine,
};
const tsx = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs")).href;
const lib = "lib-work" as ProjectId;
const app = "app-work" as ProjectId;
let db: Db;
let ctx: RunContext;
let nexus: string;

async function origin(root: string, name: string): Promise<string> {
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "VERSION"), "1.5.0-SNAPSHOT\n");
  await git(["init", "--quiet", "-b", "main"], { cwd: seed });
  await commitAll(seed, "init", { name: "t", email: "t@t" });
  const bare = join(root, `${name}.git`);
  await git(["clone", "--quiet", "--bare", seed, bare]);
  return bare;
}

const unit = (key: string, repo: string, after: string[] = []) => ({ key, repo, title: `write ${key}`, goal: `write ${key}`, acceptance: ["a"], after });
const add = (project: ProjectId, ...units: ReturnType<typeof unit>[]) => applyDelta(db, project, PlanDelta.parse({ add: units }), null);
const amendAfter = (project: ProjectId, ref: string, after: string[]) => applyDelta(db, project, PlanDelta.parse({ amend: [{ unit: ref, after }] }), null);
const merge = (project: ProjectId, seq: number) => {
  for (const state of ["building", "judging", "ready", "merged"] as const) transitionUnit(db, getUnitBySeq(db, project, seq).id, state);
};
const why = (r: { unit: { seq: number }; reason: string }[]) => r.map((x) => [x.unit.seq, x.reason]);

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "yagura-cross-"));
  nexus = join(root, "nexus");
  mkdirSync(nexus);
  const boot: Bootstrap = { home: join(root, "home"), skillsDir: join(root, "skills"), bind: "", port: 0, tokenFile: "", auth: true };
  db = openStore(layout(boot).db);
  ctx = { db, boot, adapters: { claude: fake }, cli: [process.execPath, "--import", tsx, fixtures("evidence-shim.ts")] };
  addRepo(db, { id: "lib", url: await origin(root, "lib"), defaultBranch: "main" });
  addRepo(db, { id: "app", url: await origin(root, "app"), defaultBranch: "main" });
  addEnvironment(db, { id: "local", name: "local", provider: "local-process", capacity: 2 });
  setValue(db, "local" as EnvironmentId, { name: "NEXUS", value: nexus });
  for (const [id, repo] of [
    [lib, "lib"],
    [app, "app"],
  ] as const) {
    addProject(db, { id, name: id, goal: "g", predicate: "x", repos: [repo as RepoId] });
    setProjectEnvironment(db, id, "local" as EnvironmentId);
    setMergePolicy(db, id, "auto");
  }
  process.env.FAKE_MODE = "engine";
});

describe("a unit after another project's unit", () => {
  it("waits with the project and unit named until it merges, then is ready", () => {
    add(lib, unit("api", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    expect(why(readiness(db, app).waiting)).toEqual([[1, "waiting for lib-work/U1 to merge (now waiting)"]]);
    expect(readiness(db, app).ready).toEqual([]);
    setProjectState(db, lib, "closed");
    expect(why(readiness(db, app).waiting)).toEqual([[1, "waiting for lib-work/U1 to merge (now waiting; project lib-work is closed)"]]);
    merge(lib, 1);
    expect(readiness(db, app).ready.map((u) => u.seq)).toEqual([1]);
  });

  it("is stuck, naming it, when that unit is dropped", () => {
    add(lib, unit("api", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    transitionUnit(db, getUnitBySeq(db, lib, 1).id, "dropped");
    expect(why(readiness(db, app).stuck)).toEqual([[1, "comes after lib-work/U1, which was dropped"]]);
  });

  it("can be moved off a dropped unit by amending its after, even once its unit lead has looked", () => {
    add(lib, unit("api", "lib"), unit("api2", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    const stuck = getUnitBySeq(db, app, 1).id;
    transitionUnit(db, getUnitBySeq(db, lib, 1).id, "dropped");
    transitionUnit(db, stuck, "stuck", { reason: "comes after lib-work/U1, which was dropped" });
    updateAttempt(db, createAttempt(db, stuck, "claude", null).id, { role: "lead" });
    expect(() => applyDelta(db, app, PlanDelta.parse({ amend: [{ unit: "U1", title: "new" }] }), null)).toThrow("already started (stuck)");
    amendAfter(app, "U1", ["lib-work/U2"]);
    expect(getUnit(db, stuck).state).toBe("waiting");
    expect(why(readiness(db, app).waiting)).toEqual([[1, "waiting for lib-work/U2 to merge (now waiting)"]]);
    merge(lib, 2);
    expect(readiness(db, app).ready.map((u) => u.seq)).toEqual([1]);
  });

  it("keeps a unit that is stuck for another reason unamendable", () => {
    add(lib, unit("api", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    transitionUnit(db, getUnitBySeq(db, app, 1).id, "stuck", { reason: "engine error before it started" });
    expect(() => amendAfter(app, "U1", [])).toThrow("amend: U1 has already started (stuck)");
  });

  it("is refused for an unknown project or unit, and for a cycle across projects", () => {
    add(lib, unit("api", "lib"));
    expect(() => add(app, unit("use", "app", ["nope/U1"]))).toThrow("there is no project nope");
    expect(() => add(app, unit("use", "app", ["lib-work/U9"]))).toThrow("there is no unit lib-work/U9");
    expect(() => add(app, unit("use", "app", ["lib-work/api"]))).toThrow('"lib-work/api"');
    add(app, unit("use", "app", ["lib-work/U1"]));
    expect(() => amendAfter(lib, "U1", ["app-work/U1"])).toThrow("dependency cycle through units U1 -> app-work/U1 -> U1");
    expect(getUnitBySeq(db, lib, 1).after).toEqual([]);
  });

  it("is refused when that unit's project only starts once this one closes", () => {
    addProject(db, { id: "later", name: "later", goal: "g", predicate: "x", repos: ["lib" as RepoId], after: [app] });
    add("later" as ProjectId, unit("api", "lib"));
    expect(() => add(app, unit("use", "app", ["later/U1"]))).toThrow("project later only starts once app-work closes");
  });

  it("is shown by project and unit number in status and on both units' dependency lists", () => {
    add(lib, unit("api", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    expect(generateStatus(db, ctx.boot, app, 0)).toContain("| write use | lib-work/U1 |");
    const needs = dependencyEdges(db, getUnitBySeq(db, app, 1));
    expect(needs.map((e) => [e.direction, e.other.projectId, e.other.name, e.state.text])).toEqual([
      ["needs", lib, "lib-work/U1", "waits for lib-work/U1 to merge (now waiting)"],
    ]);
    const feeds = dependencyEdges(db, getUnitBySeq(db, lib, 1));
    expect(feeds.map((e) => [e.direction, e.other.name])).toEqual([["feeds", "app-work/U1"]]);
  });
});

describe("a proposal across projects", () => {
  const thread = () => {
    const t = createThread(db, { title: "t" });
    linkThreadProject(db, t.id, lib);
    linkThreadProject(db, t.id, app);
    return t.id;
  };
  const amend = (project: ProjectId, ...units: ReturnType<typeof unit>[]) => ({ project, units });

  it("records a dependency on a unit created earlier in it, in new projects and amend entries", async () => {
    const body = {
      summary: "s",
      projects: [{ id: "fresh", goal: "g", repos: ["lib"], environment: "local", units: [unit("base", "lib")] }],
      amend: [amend(lib, unit("api", "lib", ["fresh/base"])), amend(app, unit("use", "app", ["lib-work/api"]))],
    };
    const p = addProposal(db, { threadId: thread(), messageId: null, body });
    await applyProposal(ctx, p.id);
    expect(getUnitBySeq(db, lib, 1).after).toEqual([getUnitBySeq(db, "fresh" as ProjectId, 1).id]);
    expect(getUnitBySeq(db, app, 1).after).toEqual([getUnitBySeq(db, lib, 1).id]);
  });

  it("is invalid when it names a unit that is unknown or only comes later", () => {
    const id = thread();
    const check = (after: string) => () =>
      validateProposal(
        db,
        ctx.boot,
        id,
        ProposalBody.parse({ summary: "s", amend: [amend(app, unit("use", "app", [after])), amend(lib, unit("api", "lib"))] }),
      );
    expect(check("lib-work/api")).toThrow('"lib-work/api"');
    expect(check("lib-work/U4")).toThrow("there is no unit lib-work/U4");
    expect(check("ghost/U1")).toThrow("there is no project ghost");
  });
});

describe("test builds across projects", () => {
  const publishActions = () => {
    const save = (name: string, command: string) =>
      saveAction(db, { environmentId: "local" as EnvironmentId, repoId: "lib" as RepoId, name, use: `the ${name} contract`, command });
    save("version", "cat VERSION");
    save("publish-snapshot", 'mkdir -p "$NEXUS/$YAGURA_VERSION"');
    save("snapshot-available", 'test -d "$NEXUS/$YAGURA_VERSION"');
  };
  const expectPinned = () => {
    const built = getUnitBySeq(db, lib, 1);
    const used = getUnitBySeq(db, app, 1);
    const [pub] = listPublications(db, built.id);
    expect(pub).toMatchObject({ state: "published", sha: built.mergedSha });
    expect(used.state).toBe("merged");
    const brief = readFileSync(layout(ctx.boot).brief(app, 1, 1), "utf8");
    expect(brief).toContain(`- lib-work/U1 (lib) is published as ${pub!.version}`);
    expect(brief).toContain(`- YAGURA_VERSION_LIB=${pub!.version}`);
  };

  it("publishes the library and the other project's unit builds on that version", async () => {
    publishActions();
    add(lib, unit("api", "lib"));
    add(app, unit("use", "app", ["lib-work/U1"]));
    await new Engine(ctx, { tickMs: 50 }).runUntilIdle();
    expectPinned();
  }, 90_000);

  it("publishes for a waiting unit when the library's project is closed and outside the engine's scope", async () => {
    publishActions();
    add(lib, unit("api", "lib"));
    await new Engine(ctx, { projectId: lib, tickMs: 50 }).runUntilIdle();
    expect(getUnit(db, getUnitBySeq(db, lib, 1).id).state).toBe("merged");
    expect(listPublications(db, getUnitBySeq(db, lib, 1).id)).toEqual([]);
    setProjectState(db, lib, "closed");
    add(app, unit("use", "app", ["lib-work/U1"]));
    expect(why(readiness(db, app).waiting)).toEqual([[1, "waiting for lib-work/U1's test build"]]);
    await new Engine(ctx, { projectId: app, tickMs: 50 }).runUntilIdle();
    expectPinned();
  }, 90_000);
});
