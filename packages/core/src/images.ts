import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Bootstrap } from "./config.js";
import { layout } from "./paths.js";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;

export class ImageRejected extends Error {}

const starts = (b: Buffer, at: number, s: string | number[]) =>
  typeof s === "string" ? b.subarray(at, at + s.length).toString("latin1") === s : s.every((x, i) => b[at + i] === x);

const KINDS: Record<string, { ext: string; matches: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", matches: (b) => starts(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  "image/jpeg": { ext: "jpg", matches: (b) => starts(b, 0, [0xff, 0xd8, 0xff]) },
  "image/gif": { ext: "gif", matches: (b) => starts(b, 0, "GIF87a") || starts(b, 0, "GIF89a") },
  "image/webp": { ext: "webp", matches: (b) => starts(b, 0, "RIFF") && starts(b, 8, "WEBP") },
};

export interface DecodedImage {
  ext: string;
  bytes: Buffer;
}

// The dashboard sends clipboard images as base64 in the JSON body. Everything is checked here, before a thread or a file exists.
export function decodeImages(raw: unknown): DecodedImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ImageRejected("images must be a list");
  if (raw.length > MAX_IMAGES) throw new ImageRejected(`attach at most ${MAX_IMAGES} images to one message`);
  return raw.map((item: { type?: unknown; data?: unknown }) => {
    const kind = typeof item?.type === "string" ? KINDS[item.type] : undefined;
    if (!kind) throw new ImageRejected("an image must be png, jpeg, gif or webp");
    if (typeof item.data !== "string" || !item.data) throw new ImageRejected("an image needs its data");
    const bytes = Buffer.from(item.data, "base64");
    if (bytes.length > MAX_IMAGE_BYTES) throw new ImageRejected(`an image can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    if (!kind.matches(bytes)) throw new ImageRejected(`the data is not a ${kind.ext} image`);
    return { ext: kind.ext, bytes };
  });
}

// Under the thread's own directory, which is the watchman's working folder, so its Read tool can open the file.
export function saveImages(boot: Bootstrap, threadId: number, images: DecodedImage[]): string[] {
  if (!images.length) return [];
  const dir = join(layout(boot).thread(threadId), "images");
  mkdirSync(dir, { recursive: true });
  return images.map((img) => {
    const path = join(dir, `${Date.now()}-${randomBytes(4).toString("hex")}.${img.ext}`);
    writeFileSync(path, img.bytes);
    return path;
  });
}

export function attachImages(text: string, paths: string[]): string {
  const lines = paths.map((p) => `[image attached: ${p}]`).join("\n");
  return [text.trim(), lines].filter(Boolean).join("\n\n");
}
