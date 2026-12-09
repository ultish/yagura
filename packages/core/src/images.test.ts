import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Bootstrap } from "./config.js";
import { ImageRejected, MAX_IMAGE_BYTES, attachImages, decodeImages, saveImages } from "./images.js";
import { layout } from "./paths.js";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest of a tiny png")]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jfif")]);
const gif = Buffer.from("GIF89a-body");
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 ")]);
const b64 = (b: Buffer) => b.toString("base64");

const boot = (): Bootstrap => ({ home: mkdtempSync(join(tmpdir(), "yagura-images-")), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true });

describe("pasted images", () => {
  it("stores each image under the thread's own directory and says where, ending in the right extension", () => {
    const b = boot();
    const decoded = decodeImages([
      { type: "image/png", data: b64(png) },
      { type: "image/jpeg", data: b64(jpeg) },
      { type: "image/gif", data: b64(gif) },
      { type: "image/webp", data: b64(webp) },
    ]);
    const paths = saveImages(b, 7, decoded);
    expect(paths.map((p) => p.split(".").at(-1))).toEqual(["png", "jpg", "gif", "webp"]);
    for (const p of paths) expect(p.startsWith(join(layout(b).thread(7), "images") + "/")).toBe(true);
    expect(readFileSync(paths[0]!).equals(png)).toBe(true);
    expect(readFileSync(paths[1]!).equals(jpeg)).toBe(true);
    expect(new Set(paths).size).toBe(4);
    expect(readdirSync(join(layout(b).thread(7), "images"))).toHaveLength(4);
  });

  it("keeps two pastes of the same image apart", () => {
    const b = boot();
    const a = saveImages(b, 1, decodeImages([{ type: "image/png", data: b64(png) }]));
    const c = saveImages(b, 1, decodeImages([{ type: "image/png", data: b64(png) }]));
    expect(a[0]).not.toBe(c[0]);
  });

  it("refuses types other than png, jpeg, gif and webp, and bytes that are not the type they claim", () => {
    expect(() => decodeImages([{ type: "image/svg+xml", data: b64(Buffer.from("<svg/>")) }])).toThrow(ImageRejected);
    expect(() => decodeImages([{ type: "application/pdf", data: b64(Buffer.from("%PDF-1.4")) }])).toThrow(/png, jpeg, gif or webp/);
    expect(() => decodeImages([{ type: "image/png", data: b64(Buffer.from("#!/bin/sh\necho hi")) }])).toThrow(ImageRejected);
    expect(() => decodeImages([{ type: "image/png", data: b64(jpeg) }])).toThrow(ImageRejected);
  });

  it("refuses an image over the size limit and accepts one exactly at it", () => {
    const at = Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES - png.length)]);
    expect(at.length).toBe(MAX_IMAGE_BYTES);
    expect(decodeImages([{ type: "image/png", data: b64(at) }])).toHaveLength(1);
    const over = Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES - png.length + 1)]);
    expect(() => decodeImages([{ type: "image/png", data: b64(over) }])).toThrow(/5 MB/);
  });

  it("refuses malformed payloads and too many images, and writes nothing when any one is refused", () => {
    expect(() => decodeImages("nope")).toThrow(ImageRejected);
    expect(() => decodeImages([{ type: "image/png" }])).toThrow(ImageRejected);
    expect(() => decodeImages([{ type: "image/png", data: "" }])).toThrow(ImageRejected);
    expect(() => decodeImages(Array.from({ length: 5 }, () => ({ type: "image/png", data: b64(png) })))).toThrow(/at most 4/);
    const b = boot();
    expect(() =>
      saveImages(
        b,
        3,
        decodeImages([
          { type: "image/png", data: b64(png) },
          { type: "image/png", data: b64(jpeg) },
        ]),
      ),
    ).toThrow();
    expect(existsSync(join(layout(b).thread(3), "images"))).toBe(false);
  });

  it("treats a missing images field as none", () => {
    expect(decodeImages(undefined)).toEqual([]);
  });

  it("puts each path on its own line after the words, or alone when there are no words", () => {
    expect(attachImages("see this", ["/h/threads/1/images/a.png", "/h/threads/1/images/b.jpg"])).toBe(
      "see this\n\n[image attached: /h/threads/1/images/a.png]\n[image attached: /h/threads/1/images/b.jpg]",
    );
    expect(attachImages("  ", ["/x/a.png"])).toBe("[image attached: /x/a.png]");
    expect(attachImages("just words", [])).toBe("just words");
  });
});
