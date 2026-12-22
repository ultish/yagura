import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Inside an agent session the shell carries the worker's YAGURA_* variables (a push branch, an attempt, the real YAGURA_HOME);
// tests that inherit process.env must see none of them, and code that falls back to process.env must never reach the developer's home.
for (const k of Object.keys(process.env)) if (k.startsWith("YAGURA_")) delete process.env[k];
process.env.YAGURA_HOME = mkdtempSync(join(tmpdir(), "yagura-test-home-"));

// A test that forgets to point harness.<id>.bin at a fake would start the developer's real agent, spending real money with permission checks off.
const noAgents = mkdtempSync(join(tmpdir(), "yagura-test-bin-"));
for (const name of ["claude", "codex"]) {
  const stub = join(noAgents, name);
  writeFileSync(stub, `#!/bin/sh\necho "a test tried to run the real ${name}: set harness.${name}.bin to a fake" >&2\nexit 97\n`);
  chmodSync(stub, 0o755);
}
process.env.PATH = `${noAgents}${delimiter}${process.env.PATH ?? ""}`;
