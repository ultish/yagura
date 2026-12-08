import { describe, expect, it } from "vitest";
import { contextShown, contextUsed } from "./context";
import { tokens } from "./format";

describe("contextShown", () => {
  it("shows the stored peak, so an agent page matches the Agents table", () => {
    expect(contextShown(76017, 41000)).toBe(76017);
  });
  it("falls back to the log's peak when nothing is stored", () => {
    expect(contextShown(0, 41000)).toBe(41000);
  });
  it("is 0 when neither knows", () => {
    expect(contextShown(0, 0)).toBe(0);
  });
});

describe("contextUsed", () => {
  it("shows a dash, never 0, for a session with no usage anywhere", () => {
    expect(contextUsed(0, tokens)).toBe("–");
  });
  it("formats a known size as the page asks", () => {
    expect(contextUsed(19577, tokens)).toBe("19.6k");
  });
});
