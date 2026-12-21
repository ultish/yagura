import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const testPath = "src/pages/ClosedLists.test.tsx";
const selectedTest = resolve(testPath);
const headTest = new URL(`../../../../apps/web/${testPath}`, import.meta.url);

export default {
  esbuild: { jsx: "automatic" },
  plugins: [
    {
      name: "unit-agents-acceptance",
      enforce: "pre",
      load(id) {
        if (id === selectedTest) return readFileSync(headTest, "utf8");
      },
    },
  ],
  test: { include: [testPath] },
};
