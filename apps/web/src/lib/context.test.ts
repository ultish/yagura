import { describe, expect, it } from "vitest";
import { contextShown, contextText } from "./context";

describe("contextShown", () => {
  it("shows the stored peak, so an agent page matches the Agents table", () => {
    expect(contextShown(76017, false, 41000)).toEqual({ peak: 76017, estimated: false });
    expect(contextShown(76017, true, 0)).toEqual({ peak: 76017, estimated: true });
  });
  it("falls back to the log's reported peak when nothing is stored", () => {
    expect(contextShown(0, false, 41000)).toEqual({ peak: 41000, estimated: false });
  });
});

describe("contextText", () => {
  it("marks an estimate and only an estimate", () => {
    expect(contextText(41000, true)).toBe("≈41.0k");
    expect(contextText(41000, false)).toBe("41.0k");
    expect(contextText(0, true)).toBe("–");
  });
});
