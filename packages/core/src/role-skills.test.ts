import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const skillsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "yagura", "skills");
const read = (name: string) => readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");

describe("yagura-worker skip list", () => {
  const skipLine = read("yagura-worker")
    .split("\n")
    .find((l) => l.includes("Skip pstack's landing and orchestration steps"))!;

  it("names the pstack 0.15.0 orchestration playbooks and not the removed Orchestrate", () => {
    for (const step of ["autopilot-full", "autopilot-stack", "multi-phase-plan"]) expect(skipLine).toContain(step);
    expect(skipLine).not.toContain("Orchestrate");
  });
});

describe.each(["yagura-worker", "yagura-judge", "yagura-unit-lead"])("%s pstack rules", (name) => {
  const text = read(name);

  it("makes the yagura brief override worker.md's bar and PR format, keeping its question-tool ban", () => {
    expect(text).toContain("overrides pstack's poteto-mode `worker.md`");
    expect(text).toContain("PR format does not apply");
    expect(text).toContain("tools that ask a person a question");
  });

  it("starts read-only helpers with the worker.md line, an explicit model and effort", () => {
    expect(text).toContain("`Read <path>/worker.md before anything else.`");
    expect(text).toContain("explicit model and effort");
  });

  it("keeps fan-out skills out unless read-only, and forbids worktrees", () => {
    expect(text).toMatch(/`swarm`, `arena`, `interrogate`, and the eval playbook/);
    expect(text).toContain("create git worktrees");
    expect(text).toContain("worktree isolation");
  });
});
