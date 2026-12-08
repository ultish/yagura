import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeCheckout } from "./cleanup.js";
import { runShell } from "./evidence.js";

const checkout = () => {
  const dir = join(mkdtempSync(join(tmpdir(), "yagura-cleanup-")), "co");
  mkdirSync(dir);
  writeFileSync(join(dir, "file"), "x");
  return dir;
};
const failing = (code: string, times: number) => {
  let left = times;
  return (path: string) => {
    if (left-- > 0) throw Object.assign(new Error(`${code}: cannot remove ${path}`), { code });
    rmSync(path, { recursive: true, force: true });
  };
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("removeCheckout", () => {
  it.each(["ENOTEMPTY", "EBUSY"])("tries again after %s and removes the checkout", async (code) => {
    const dir = checkout();
    expect(await removeCheckout(dir, failing(code, 2))).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  it("gives up on a checkout that stays busy, and says why instead of throwing", async () => {
    const dir = checkout();
    expect(await removeCheckout(dir, failing("EBUSY", Infinity))).toContain("EBUSY");
    expect(existsSync(dir)).toBe(true);
  });
});

describe("runShell with reapLeftovers", () => {
  it.each([
    ["its output closed", "sleep 20 >/dev/null 2>&1 &"],
    ["the run's output held open", "sleep 20 &"],
  ])(
    "stops a background process with %s, and returns without waiting for it",
    async (_name, background) => {
      const began = Date.now();
      const r = await runShell(`${background} echo $!`, tmpdir(), process.env, 60, { reapLeftovers: true });
      expect(r.exitCode).toBe(0);
      expect(Date.now() - began).toBeLessThan(10_000);
      expect(alive(Number(r.stdout.toString().trim()))).toBe(false);
    },
    30_000,
  );
});
