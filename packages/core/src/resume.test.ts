import { describe, expect, it } from "vitest";
import type { Attempt, AttemptId } from "./domain.js";
import { chooseResume } from "./resume.js";
import { contextWindow } from "./context-window.js";

const attempt = (n: number, over: Partial<Attempt> = {}): Attempt =>
  ({
    id: n as AttemptId,
    n,
    role: "worker",
    harness: "claude",
    model: "claude-opus-5-5",
    state: "handed_off",
    sessionId: `s${n}`,
    worktreePath: "/wt",
    branch: "yagura/p/u1",
    baseSha: "abc",
    contextPeak: 50_000,
    resumesAttemptId: null,
    ...over,
  }) as Attempt;
const opts = { enabled: true, canResume: true, maxContext: 0.6 };

describe("chooseResume", () => {
  it("resumes the last worker session, again and again, as long as it can", () => {
    expect(chooseResume([attempt(1)], opts).resume?.n).toBe(1);
    expect(chooseResume([attempt(1), attempt(2, { resumesAttemptId: 1 as never })], opts).resume?.n).toBe(2);
  });

  it("ignores a judge's attempt when it looks for the worker", () => {
    expect(chooseResume([attempt(1), attempt(2, { role: "judge" })], opts).resume?.n).toBe(1);
  });

  it("has nothing to decide before a worker has handed off", () => {
    expect(chooseResume([], opts)).toEqual({ resume: null, fresh: null });
    expect(chooseResume([attempt(1, { state: "failed" })], opts)).toEqual({ resume: null, fresh: null });
  });

  it("starts fresh when the session cannot be resumed, and says why", () => {
    const fresh = (attempts: Attempt[], o = opts) => chooseResume(attempts, o).fresh;
    expect(fresh([attempt(1)], { ...opts, enabled: false })).toBe("attempt 1 is not resumed: resume is off");
    expect(fresh([attempt(1)], { ...opts, canResume: false })).toBe("attempt 1 ran on claude, which cannot resume");
    expect(fresh([attempt(1, { sessionId: null })])).toBe("attempt 1 left no session to resume");
    expect(fresh([attempt(1, { model: "claude-opus-5-5[1m]", contextPeak: 700_000 })])).toBe("attempt 1 peaked at 70% of its context window");
    expect(chooseResume([attempt(1, { model: "claude-opus-5-5[1m]", contextPeak: 500_000 })], opts).resume?.n).toBe(1);
  });
});

describe("chooseResume when the round escalates to the expert model", () => {
  it("starts fresh instead of resuming the default model's session", () => {
    expect(chooseResume([attempt(1)], { ...opts, escalating: true })).toEqual({
      resume: null,
      fresh: "attempt 1 ran on the default model, so the expert model starts a fresh session",
    });
  });
  it("still resumes when the last session already ran on the expert model", () => {
    expect(chooseResume([attempt(1)], { ...opts, escalating: false }).resume?.n).toBe(1);
  });
});

describe("configured context windows", () => {
  it("falls back to 200k, or 1M for a 1m model, when nothing matches", () => {
    expect(contextWindow("claude-opus-5-5")).toBe(200_000);
    expect(contextWindow(null)).toBe(200_000);
    expect(contextWindow("claude-opus-5-5[1m]")).toBe(1_000_000);
    expect(contextWindow("claude-opus-5-5", ["other-*=500000"])).toBe(200_000);
  });

  it("matches an exact name or a * pattern, ignoring case, and the most specific entry wins", () => {
    expect(contextWindow("my-llm", ["my-llm=2000000"])).toBe(2_000_000);
    expect(contextWindow("Big-Model-v2", ["big-model-*=400000"])).toBe(400_000);
    expect(contextWindow("big-model-v2", ["big-*=300000", "big-model-*=400000"])).toBe(400_000);
    expect(contextWindow("big-model-v2", ["big-model-*=400000", "big-*=300000"])).toBe(400_000);
    expect(contextWindow("xbig-model", ["big-model=400000"])).toBe(200_000);
  });

  it("lets a configured window override the 1m guess", () => {
    expect(contextWindow("opus[1m]", ["opus*=2000000"])).toBe(2_000_000);
  });

  it("changes the resume decision", () => {
    const a = attempt(1, { model: "my-llm", contextPeak: 300_000 });
    expect(chooseResume([a], opts).fresh).toBe("attempt 1 peaked at 150% of its context window");
    expect(chooseResume([a], { ...opts, windows: ["my-llm=1000000"] }).resume?.n).toBe(1);
    expect(chooseResume([a], { ...opts, windows: ["my-llm=400000"] }).fresh).toBe("attempt 1 peaked at 75% of its context window");
  });
});
