import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Inside an agent session the shell carries the worker's YAGURA_* variables (a push branch, an attempt, the real YAGURA_HOME);
// tests that inherit process.env must see none of them, and code that falls back to process.env must never reach the developer's home.
for (const k of Object.keys(process.env)) if (k.startsWith("YAGURA_")) delete process.env[k];
process.env.YAGURA_HOME = mkdtempSync(join(tmpdir(), "yagura-test-home-"));
