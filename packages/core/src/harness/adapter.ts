import type { HarnessEvent } from "../domain.js";

export interface HarnessRun {
  prompt: string;
  cwd?: string;
  home?: string;
  role?: string;
  sandboxProfile?: "restricted" | "loopback" | "full-access";
  shellEnv?: readonly string[];
  requiredSkills?: readonly string[];
  bin: string | null;
  model: string | null;
  permissionMode: string;
  pluginDirs: string[];
  addDirs: string[];
  extraArgs: string[];
  resume?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  // A worker may push its own unit's branch; every other session is denied git push.
  pushes?: boolean;
  // Extra Claude Code settings as JSON (hooks yagura needs), merged over the developer's own.
  settings?: string;
  hooks?: Record<string, unknown>;
}

export interface HarnessAdapter {
  id: string;
  canResume: boolean;
  // A project adapter needs a separate policy to run the read-only watchman.
  canRunWatchman?: boolean;
  // Set in the session's environment after the daemon's own, before the run's.
  env?: Record<string, string>;
  command(run: HarnessRun): { argv: string[]; stdin: string; skills?: string[] };
  // Present when the harness keeps reading stdin: encodes a message the developer sends mid-run. The session must close stdin itself.
  message?(text: string): string;
  createParser?(): HarnessAdapter["parse"];
  parse(line: string): HarnessEvent[];
}
