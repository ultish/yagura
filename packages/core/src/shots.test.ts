import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ProjectId, RepoId } from "./domain.js";
import { putArtifact } from "./evidence.js";
import { layout } from "./paths.js";
import { compareShots, decodePng, diffPixels } from "./shot-diff.js";
import { compareUnitShots, nameShots, unitShots } from "./shots.js";
import { addProject, addRepo, addUnit, createAttempt, getUnit, openStore, transitionUnit } from "./store.js";

type Colour = [number, number, number];
const DARK: Colour = [10, 10, 10];
const LIGHT: Colour = [240, 240, 240];

function png(width: number, height: number, at: (x: number, y: number) => Colour): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(at(x, y), y * (width * 3 + 1) + 1 + x * 3);
  const chunk = (name: string, body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const named = Buffer.concat([Buffer.from(name), body]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([head, named, sum]);
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(width, 0);
  size.writeUInt32BE(height, 4);
  size.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const plain = (height = 400) => png(100, height, () => DARK);
const boxed = (from: number, height = 400) => png(100, height, (_, y) => (y >= from && y < from + 40 ? LIGHT : DARK));
const diff = (a: Buffer, b: Buffer) => diffPixels(decodePng(a)!, decodePng(b)!);

describe("comparing two pictures", () => {
  it("says how much changed and where", () => {
    expect(diff(plain(), boxed(200))).toEqual({ percent: 10, top: 200, width: 100 });
    expect(diff(plain(), plain())).toEqual({ percent: 0, top: 0, width: 100 });
  });

  it("does not see grain", () => {
    const grain = png(100, 400, (x, y) => ((x + y) % 2 ? DARK : [22, 22, 22]));
    expect(diff(plain(), grain).percent).toBe(0);
  });

  it("counts a page that grew", () => {
    expect(diff(plain(300), plain(400))).toEqual({ percent: 25, top: 300, width: 100 });
  });

  it("decodes every filter as another tool wrote it", () => {
    // 8 wide and 5 high, one row per filter type 0 to 4, over the same gradient.
    const [w, h] = [8, 5];
    const px = (x: number, y: number, c: number) => (x * 31 + y * 57 + c * 13) & 255;
    const rows = Array.from({ length: h }, (_, y) => {
      const row = Buffer.alloc(w * 3 + 1);
      row[0] = y;
      for (let i = 0; i < w * 3; i++) {
        const v = (yy: number, ii: number) => (yy < 0 || ii < 0 ? 0 : px(Math.floor(ii / 3), yy, ii % 3));
        const [a, b, c] = [v(y, i - 3), v(y - 1, i), i < 3 ? 0 : v(y - 1, i - 3)];
        const p = a + b - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        row[i + 1] = v(y, i) - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][y]!;
      }
      return row;
    });
    const whole = png(w, h, () => DARK);
    const at = whole.indexOf("IDAT") - 4;
    const body = deflateSync(Buffer.concat(rows));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const file = Buffer.concat([whole.subarray(0, at), head, Buffer.from("IDAT"), body, Buffer.alloc(4), whole.subarray(whole.indexOf("IEND") - 4)]);
    const out = decodePng(file)!;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) expect(out.data[(y * w + x) * 3 + c], `${x},${y},${c}`).toBe(px(x, y, c));
  });

  it("gives up quietly on what it cannot read", () => {
    const bad = join(mkdtempSync(join(tmpdir(), "yagura-shot-")), "x.png");
    writeFileSync(bad, "not a picture");
    expect(compareShots({ before: bad, after: "/nowhere.png" }).percent).toBeNull();
  });
});

describe("naming pictures", () => {
  it("groups the versions of one subject", () => {
    const names = ["slider", "alert-dialog", "alert-flash", "card"].flatMap((s) =>
      ["dark", "light"].flatMap((t) => ["390", "1440"].map((w) => `${s}-app-${t}-${w}.png`)),
    );
    const named = nameShots(names);
    expect(named.get("slider-app-dark-390.png")).toEqual({ subject: "slider", variant: "dark, 390px" });
    expect(named.get("alert-flash-app-light-1440.png")).toEqual({ subject: "alert flash", variant: "light, 1440px" });
  });

  it("keeps two screens apart", () => {
    const named = nameShots(["home-390.png", "home-1440.png", "about-390.png"]);
    expect([...new Set([...named.values()].map((n) => n.subject))]).toEqual(["home", "about"]);
  });
});

describe("a unit's screenshots", () => {
  it("are compared with the last merged unit's, the clearest change first", async () => {
    const boot = { home: mkdtempSync(join(tmpdir(), "yagura-shots-")), skillsDir: "", bind: "", port: 0, tokenFile: "", auth: true };
    const db = openStore(layout(boot).db);
    const projectId = "p" as ProjectId;
    addRepo(db, { id: "r", url: "/r", defaultBranch: "main" });
    addProject(db, { id: "p", name: "p", goal: "g", predicate: "x", repos: ["r" as RepoId] });
    const unit = (files: Record<string, Buffer>) => {
      const u = addUnit(db, { projectId, type: "work", repoId: "r" as RepoId, goal: "g", acceptance: [], timeboxSeconds: 60, maxAttempts: 1 });
      transitionUnit(db, u.id, "building");
      const attempt = createAttempt(db, u.id, "claude", null);
      const run = Number(
        db
          .prepare(
            "INSERT INTO evidence_runs (attempt_id, at, sha, label, command, exit_code, duration_ms, created_at) VALUES (?, 'head', 'x', 'shots', 'c', 0, 1, 't')",
          )
          .run(attempt.id).lastInsertRowid,
      );
      for (const [name, data] of Object.entries(files))
        putArtifact(db, boot, { projectId, attemptId: attempt.id, kind: "file", label: `shots@head ${name}`, data, evidenceRunId: run });
      return u.id;
    };
    const finish = (id: ReturnType<typeof unit>, ...states: ("judging" | "ready" | "merged" | "dropped")[]) => states.forEach((s) => transitionUnit(db, id, s));
    finish(unit({ "shots/home.png": plain(), "about.png": plain(), "help.png": plain() }), "judging", "ready", "merged");
    finish(unit({ "about.png": boxed(0) }), "dropped");
    const id = unit({
      "home.png": boxed(200),
      "about.png": plain(),
      "help.png": png(100, 400, (x, y) => (y === 9 && x < 80 ? LIGHT : DARK)),
      "fresh.png": plain(),
    });
    const u = getUnit(db, id);

    const first = unitShots(db, boot, u);
    expect(first.comparing).toBe(2);
    await compareUnitShots(db, boot, u);
    const { shots, comparing } = unitShots(db, boot, u);
    expect(comparing).toBe(0);
    expect(shots.map((s) => [s.name, s.change])).toEqual([
      ["fresh.png", "new"],
      ["home.png", "changed"],
      ["help.png", "slight"],
      ["about.png", "same"],
    ]);
    expect(shots[1]).toMatchObject({ percent: 10, top: 1.4 });
  });
});
