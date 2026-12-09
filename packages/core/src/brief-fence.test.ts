import { describe, expect, it } from "vitest";
import { renderBrief } from "./brief.js";
import type { RenderedBrief } from "./domain.js";

const YAML = ["stages:", "  - build", "", "build:", "    script:", '      - echo "@user *.js `x`"'].join("\n");

describe("renderBrief with a fenced block", () => {
  const brief = {
    goal: `Write:\n\`\`\`yaml\n${YAML}\n\`\`\``,
    acceptance: ["ok"],
    notes: [],
    context: ["why", `the file\n\`\`\`yaml\n${YAML}\n\`\`\``],
    repo: { id: "r", worktree: "/w", branch: "b", baseSha: "abc" },
    readonly: [],
    env: {},
    forbidden: [],
    environment: "e",
    timeboxMinutes: 5,
    method: "m",
    report: "r",
    standing: "",
  } as unknown as RenderedBrief;

  it("keeps the block in context unchanged and on its own lines", () => {
    const out = renderBrief(brief);
    expect(out).toContain(`\n\`\`\`yaml\n${YAML}\n\`\`\`\n`);
    const context = out.split("## CONTEXT\n")[1]!.split("\n\n## READONLY")[0]!;
    expect(context).toContain(`\n${YAML}\n`);
    expect(context.split("\n").filter((l) => l.startsWith("```"))).toHaveLength(2);
  });

  it("puts a block that starts an item on its own line, not after the dash", () => {
    const out = renderBrief({ ...brief, context: [`\`\`\`yaml\n${YAML}\n\`\`\``] });
    expect(out).not.toMatch(/^- ```/m);
    expect(out).toContain(`\n\`\`\`yaml\n${YAML}\n\`\`\`\n`);
  });
});
