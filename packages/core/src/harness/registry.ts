import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";

import type { HarnessAdapter } from "./adapter.js";

export const builtinAdapters: Record<string, HarnessAdapter> = { claude: claudeAdapter, codex: codexAdapter };
