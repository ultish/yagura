import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, MAX_IMAGES, checkImages } from "./pasted-image";

const file = (type: string, size = 10) => ({ type, size }) as File;

describe("checkImages", () => {
  it("keeps png, jpeg, gif and webp and turns away anything else with a reason", () => {
    const ok = [file("image/png"), file("image/jpeg"), file("image/gif"), file("image/webp")];
    expect(checkImages([], ok)).toEqual({ accepted: ok, problem: null });
    expect(checkImages([], [file("image/svg+xml")])).toEqual({ accepted: [], problem: "Only png, jpeg, gif and webp images can be attached." });
    expect(checkImages([], [file("application/pdf")]).accepted).toEqual([]);
  });

  it("turns away an image over 5 MB and keeps one exactly at it", () => {
    expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(checkImages([], [file("image/png", MAX_IMAGE_BYTES)]).accepted).toHaveLength(1);
    expect(checkImages([], [file("image/png", MAX_IMAGE_BYTES + 1)])).toEqual({ accepted: [], problem: "An image can be at most 5 MB." });
  });

  it("stops at four images in all, counting those already attached", () => {
    const have = Array.from({ length: MAX_IMAGES - 1 }, () => file("image/png"));
    const r = checkImages(have, [file("image/png"), file("image/gif")]);
    expect(r.accepted).toHaveLength(1);
    expect(r.problem).toBe("At most 4 images go with one message.");
  });
});
