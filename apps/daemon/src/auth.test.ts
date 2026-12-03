import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Bootstrap } from "@yagura/core";
import { createApp } from "./server.js";
import { resolveAuth } from "./auth.js";
import { openStore } from "@yagura/core";

const bootOf = (over: Partial<Bootstrap>): Bootstrap => {
  const home = mkdtempSync(join(tmpdir(), "yagura-auth-"));
  return { home, skillsDir: "", bind: "0.0.0.0", port: 0, tokenFile: join(home, "token"), auth: true, ...over };
};

describe("resolveAuth", () => {
  it("beyond localhost with the default settings creates a token and does not warn", () => {
    const boot = bootOf({});
    const { token, warning } = resolveAuth(boot);
    expect(token).toBe(readFileSync(boot.tokenFile, "utf8").trim());
    expect(token).toHaveLength(48);
    expect(warning).toBeNull();
  });

  it("on localhost needs no token", () => {
    const boot = bootOf({ bind: "127.0.0.1" });
    expect(resolveAuth(boot)).toEqual({ token: null, warning: null });
    expect(existsSync(boot.tokenFile)).toBe(false);
  });

  it("with auth off beyond localhost has no token, writes none, and warns", () => {
    const boot = bootOf({ auth: false });
    const { token, warning } = resolveAuth(boot);
    expect(token).toBeNull();
    expect(existsSync(boot.tokenFile)).toBe(false);
    expect(warning).toMatch(/WARNING.*auth is off.*0\.0\.0\.0.*anyone who can reach/i);
  });

  it("with auth off on localhost does not warn", () => {
    expect(resolveAuth(bootOf({ auth: false, bind: "localhost" }))).toEqual({ token: null, warning: null });
  });

  it("drives the API: default rejects a tokenless request, auth off accepts it", async () => {
    const db = openStore(":memory:");
    const on = createApp({ db, boot: bootOf({}), token: resolveAuth(bootOf({})).token });
    expect((await on.request("/api/projects")).status).toBe(401);
    const off = bootOf({ auth: false });
    const open = createApp({ db, boot: off, token: resolveAuth(off).token });
    expect((await open.request("/api/projects")).status).toBe(200);
  });
});
