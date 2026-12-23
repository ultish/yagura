import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { inflateSync } from "node:zlib";

// Runs in its own thread, and from source as well as from the build, so it imports nothing of yagura's.
export interface Pixels {
  width: number;
  height: number;
  channels: number;
  data: Uint8Array;
}

export interface ShotDiff {
  // Share of the picture that looks different, 0 to 100, or null when the two could not be compared.
  percent: number | null;
  // Where the largest change starts, in pixels from the top.
  top: number;
  width: number;
}

export interface ShotPair {
  before: string;
  after: string;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const MAX_PIXELS = 60_000_000;
// Below this a difference is anti-aliasing or film grain, not something a person sees.
const VISIBLE = 24;
const BAND = 8;
const WINDOW = 25;

// 8-bit, non-interlaced PNG, which is what browsers write for a screenshot. Anything else is null.
export function decodePng(file: Buffer): Pixels | null {
  if (!file.subarray(0, 8).equals(SIGNATURE)) return null;
  const parts: Buffer[] = [];
  let palette: Buffer | null = null;
  let [width, height, type] = [0, 0, -1];
  for (let at = 8; at + 12 <= file.length;) {
    const size = file.readUInt32BE(at);
    const name = file.toString("latin1", at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + size);
    if (name === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      type = body[9]!;
      if (body[8] !== 8 || body[12] !== 0 || !CHANNELS[type] || !width || !height || width * height > MAX_PIXELS) return null;
    } else if (name === "PLTE") palette = body;
    else if (name === "IDAT") parts.push(body);
    else if (name === "IEND") break;
    at += size + 12;
  }
  const channels = CHANNELS[type];
  if (!channels || (type === 3 && !palette)) return null;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * height });
  if (raw.length !== (stride + 1) * height) return null;
  const data = new Uint8Array(stride * height);
  // One loop per filter: this runs over tens of millions of bytes for a tall page.
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1) + 1;
    const to = y * stride;
    const filter = raw[from - 1]!;
    data.set(raw.subarray(from, from + stride), to);
    const up = to - stride;
    if (filter === 0) continue;
    if (filter === 1) for (let x = channels; x < stride; x++) data[to + x]! += data[to + x - channels]!;
    else if (filter === 2) {
      if (y) for (let x = 0; x < stride; x++) data[to + x]! += data[up + x]!;
    } else if (filter === 3) for (let x = 0; x < stride; x++) data[to + x]! += ((x >= channels ? data[to + x - channels]! : 0) + (y ? data[up + x]! : 0)) >> 1;
    else if (filter === 4)
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? data[to + x - channels]! : 0;
        const b = y ? data[up + x]! : 0;
        const c = y && x >= channels ? data[up + x - channels]! : 0;
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        data[to + x]! += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    else return null;
  }
  if (type !== 3) return { width, height, channels, data };
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < data.length; i++) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = palette![data[i]! * 3 + c] ?? 0;
  return { width, height, channels: 3, data: rgb };
}

export function diffPixels(a: Pixels, b: Pixels): ShotDiff {
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const bands = new Uint32Array(Math.ceil(height / BAND));
  // A grey picture has one value for all three colours.
  const [ag, ab] = a.channels < 3 ? [0, 0] : [1, 2];
  const [bg, bb] = b.channels < 3 ? [0, 0] : [1, 2];
  const [p, q] = [a.data, b.data];
  let changed = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * a.width + x) * a.channels;
      const j = (y * b.width + x) * b.channels;
      const seen = 0.299 * Math.abs(p[i]! - q[j]!) + 0.587 * Math.abs(p[i + ag]! - q[j + bg]!) + 0.114 * Math.abs(p[i + ab]! - q[j + bb]!);
      if (seen <= VISIBLE) continue;
      changed++;
      bands[(y / BAND) | 0]!++;
    }
  const grown = (one: number, two: number) => (100 * Math.abs(one - two)) / Math.max(one, two);
  const percent = Math.min(100, (100 * changed) / (width * height) + grown(a.height, b.height) + grown(a.width, b.width));
  // Nothing differs in the part both have, so what changed is what was added below it.
  if (!changed) return { percent, top: a.height === b.height ? 0 : height, width: b.width };
  let sum = 0;
  let [best, at] = [0, 0];
  for (let i = 0; i < bands.length; i++) {
    sum += bands[i]! - (i >= WINDOW ? bands[i - WINDOW]! : 0);
    if (sum > best) [best, at] = [sum, Math.max(0, i - WINDOW + 1)];
  }
  while (!bands[at]) at++;
  return { percent, top: at * BAND, width: b.width };
}

export function compareShots(pair: ShotPair): ShotDiff {
  try {
    const [a, b] = [decodePng(readFileSync(pair.before)), decodePng(readFileSync(pair.after))];
    if (a && b) return diffPixels(a, b);
  } catch {}
  return { percent: null, top: 0, width: 0 };
}

const work = workerData as { yaguraShots?: ShotPair[] } | null;
if (parentPort && work?.yaguraShots) work.yaguraShots.forEach((pair, index) => parentPort!.postMessage({ index, diff: compareShots(pair) }));
