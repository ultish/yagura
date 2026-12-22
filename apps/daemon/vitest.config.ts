import { defineConfig } from "vitest/config";

export default defineConfig({ test: { setupFiles: ["../../packages/core/src/test-env.ts"] } });
