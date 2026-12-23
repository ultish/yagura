import type { Database } from "./sqlite.js";
import { titleFromGoal } from "./title.js";

// A migration that rebuilds a table (SQLite cannot change a CHECK in place) runs with foreign keys off, then checks them.
export interface Migration {
  version: number;
  sql?: string;
  rebuild?: (db: Database) => void;
}

// schema.sql is version 1, the clean start of the core-loop build; every later change to it is one entry here.
export const MIGRATIONS: readonly Migration[] = [
  // Which verification-guide page proves each acceptance line: a JSON array as long as acceptance_json, each entry null or { pages, isNew }.
  { version: 2, sql: "ALTER TABLE units ADD COLUMN proof_json TEXT NOT NULL DEFAULT '[]';" },
  // The guide page a recorded run drove, so a judge's runs can be matched to the pages a unit names.
  { version: 3, sql: "ALTER TABLE evidence_runs ADD COLUMN page TEXT;" },
  // A standing project has no end: it is never closed, and the developer adds work to it whenever they like.
  { version: 4, sql: "ALTER TABLE projects ADD COLUMN standing INTEGER NOT NULL DEFAULT 0 CHECK (standing IN (0, 1));" },
  // A release tag yagura puts on the commit that merged the unit and pushes to the forge itself; a worker's push is limited to its own branch.
  { version: 5, sql: "ALTER TABLE units ADD COLUMN tag TEXT; ALTER TABLE units ADD COLUMN tag_pushed_at TEXT;" },
  // A short human-readable name for a unit, apart from its goal, which may be as long and detailed as the work needs. Existing units get a clipped goal.
  {
    version: 6,
    sql: "ALTER TABLE units ADD COLUMN title TEXT NOT NULL DEFAULT ''; UPDATE units SET title = CASE WHEN length(goal) <= 80 THEN goal ELSE substr(goal, 1, 79) || '…' END;",
  },
  // Version 6 cut a long goal at 80 characters, mid-word; cut at a word instead.
  {
    version: 7,
    rebuild: (db) => {
      const rows = db.prepare("SELECT id, goal FROM units WHERE length(title) = 80 AND title LIKE '%…'").all() as { id: number; goal: string }[];
      const set = db.prepare("UPDATE units SET title = ? WHERE id = ?");
      for (const r of rows) set.run(titleFromGoal(r.goal), r.id);
    },
  },
  // Questions the planner or a unit lead left open on projects that have since closed asked for an answer nobody needs.
  {
    version: 8,
    sql: "UPDATE gates SET state = 'cancelled', resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE state = 'open' AND kind IN ('planner', 'lead') AND project_id IN (SELECT id FROM projects WHERE state = 'closed');",
  },
  // Where a repo lives under the home (repos/<id>), so the watchman, the dashboard, and agents can say it. Existing repos get the new layout's path; the daemon moves their folders there when it starts.
  { version: 9, sql: "ALTER TABLE repos ADD COLUMN path TEXT NOT NULL DEFAULT ''; UPDATE repos SET path = 'repos/' || id;" },
  // A message the developer took back to edit. The row stays because its turn refers to it, and so that its id is never given to a later message.
  { version: 10, sql: "ALTER TABLE thread_messages ADD COLUMN withdrawn_at TEXT;" },
  // What the developer told a unit's agents in their own words, apart from the notes yagura writes itself; and which of them each agent's brief carried.
  {
    version: 11,
    sql: `CREATE TABLE developer_notes (
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES units (id),
  body TEXT NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('saved', 'steer', 'lead', 'lead-busy')),
  steer_id INTEGER REFERENCES steers (id),
  attempt_id INTEGER REFERENCES attempts (id),
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX developer_notes_unit ON developer_notes (unit_id);
CREATE TABLE attempt_notes (
  attempt_id INTEGER NOT NULL REFERENCES attempts (id),
  note_id INTEGER NOT NULL REFERENCES developer_notes (id),
  PRIMARY KEY (attempt_id, note_id)
);`,
  },
  // The proposal that created each unit, so the project graph can box what one proposal started. Units from before this are matched to the applied proposal whose result names them.
  {
    version: 12,
    sql: `ALTER TABLE units ADD COLUMN origin_proposal_id INTEGER;
UPDATE units SET origin_proposal_id = (
  SELECT p.id FROM proposals p
  WHERE p.state = 'applied' AND p.result_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(json_extract(p.result_json, '$.units."' || units.project_id || '"')) j WHERE j.value = 'U' || units.seq)
  ORDER BY p.id LIMIT 1
);`,
  },
  // A developer's hold on one unit: while held_at is set, no agent starts on it. Stored, so it survives a restart.
  { version: 13, sql: "ALTER TABLE units ADD COLUMN held_at TEXT; ALTER TABLE units ADD COLUMN hold_reason TEXT;" },
  // The note version each run's brief carried, and every guidance and note version a project's roles have had, in the order first seen.
  {
    version: 14,
    sql: `ALTER TABLE attempts ADD COLUMN notes_sha TEXT;
CREATE TABLE project_prompt_versions (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  role TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('guidance', 'notes')),
  sha TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, role, kind, sha)
);`,
  },
  // Prompt reviews: an agent reads the units that were sent back and suggests prompt changes, which wait for the developer.
  {
    version: 15,
    sql: `CREATE TABLE prompt_reviews (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed', 'stopped')),
  units_json TEXT NOT NULL DEFAULT '[]',
  guidance_json TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  error TEXT,
  harness TEXT,
  model TEXT,
  session_id TEXT,
  pid INTEGER,
  token TEXT,
  context_peak INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE prompt_review_findings (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES prompt_reviews (id),
  cause TEXT NOT NULL,
  units_json TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE TABLE prompt_suggestions (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES prompt_reviews (id),
  role TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('guidance', 'notes')),
  cause TEXT NOT NULL,
  text TEXT NOT NULL,
  why TEXT NOT NULL,
  units_json TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  accepted_text TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'rejected')),
  before_text TEXT,
  decided_at TEXT
);`,
  },
  // A disagreement can be fixed inside its own unit. SQLite cannot widen a CHECK, so the table is remade.
  {
    version: 16,
    sql: `CREATE TABLE disagreements_next (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  unit_id INTEGER NOT NULL REFERENCES units (id),
  ref TEXT NOT NULL,
  about TEXT NOT NULL,
  reason TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('follow-up', 'fix', 'note')),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'planned', 'noted')),
  follow_up_unit_id INTEGER REFERENCES units (id),
  created_at TEXT NOT NULL
);
INSERT INTO disagreements_next SELECT * FROM disagreements;
DROP TABLE disagreements;
ALTER TABLE disagreements_next RENAME TO disagreements;
CREATE INDEX disagreements_unit ON disagreements (unit_id);`,
  },
  // The branch a project's work in a repo starts from and lands on; null means the repo's default branch. A unit that had already started
  // keeps the branch it began from, so it is written onto it, as every later start does. Reverts on those branches are scanned from their own cursor.
  {
    version: 17,
    sql: `ALTER TABLE project_repos ADD COLUMN target TEXT;
UPDATE units SET base = (SELECT default_branch FROM repos WHERE repos.id = units.repo_id) WHERE base IS NULL AND branch IS NOT NULL;
CREATE TABLE branch_revert_scans (
  repo_id TEXT NOT NULL REFERENCES repos (id),
  branch TEXT NOT NULL,
  sha TEXT NOT NULL,
  PRIMARY KEY (repo_id, branch)
);`,
  },
  // The developer's auto-merge on one unit: when they switched it on, and what it waits on now.
  { version: 18, sql: "ALTER TABLE units ADD COLUMN auto_merge_at TEXT; ALTER TABLE units ADD COLUMN auto_merge_waiting TEXT;" },
  // A unit lead's proposal to narrow what a unit must do. The developer agrees or refuses; once agreed, the planner must give each dropped
  // outcome an owner before the unit goes on, so a narrowing never loses work.
  {
    version: 19,
    sql: `CREATE TABLE scope_changes (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  unit_id INTEGER NOT NULL REFERENCES units (id),
  gate_id INTEGER REFERENCES gates (id),
  reason TEXT NOT NULL,
  old_json TEXT NOT NULL,
  new_json TEXT NOT NULL,
  dropped_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'agreed', 'applied', 'refused', 'withdrawn')),
  coverage_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX scope_changes_unit ON scope_changes (unit_id);
CREATE INDEX scope_changes_gate ON scope_changes (gate_id);`,
  },
  // A developer asking for a unit to take the next free agent slot: the number orders the asks, the latest first. Stored, so it survives a restart.
  { version: 20, sql: "ALTER TABLE units ADD COLUMN run_next INTEGER;" },
  // Keep watchman sessions tied to their harness so switching harnesses never resumes an incompatible session ID.
  { version: 21, sql: "ALTER TABLE thread_sessions ADD COLUMN harness TEXT NOT NULL DEFAULT 'claude';" },
  // How different two stored pictures look, by content, so each pair is compared once.
  // Deleting a stored file needs to know whether another run saved the same content, and a run whose files were deleted says so.
  // SQLite checks both artifact references on every deleted row, which without an index reads all of evidence_runs.
  {
    version: 22,
    sql: "CREATE INDEX artifacts_sha ON artifacts (sha256); CREATE INDEX evidence_runs_stdout ON evidence_runs (stdout_artifact_id); CREATE INDEX evidence_runs_stderr ON evidence_runs (stderr_artifact_id); ALTER TABLE evidence_runs ADD COLUMN files_deleted INTEGER NOT NULL DEFAULT 0; CREATE TABLE shot_diffs (before_sha TEXT NOT NULL, after_sha TEXT NOT NULL, percent REAL, top INTEGER NOT NULL, width INTEGER NOT NULL, PRIMARY KEY (before_sha, after_sha));",
  },
  // The engine asks what happened to a unit or an attempt on every pass, and without these each question reads the whole log.
  {
    version: 23,
    sql: "CREATE INDEX events_unit ON events (unit_id, type, id); CREATE INDEX events_attempt ON events (attempt_id, type, id);",
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)?.version ?? 1;
