import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Bootstrap } from "@yagura/core";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function loadOrCreateToken(boot: Bootstrap): string {
  if (existsSync(boot.tokenFile)) return readFileSync(boot.tokenFile, "utf8").trim();
  const token = randomBytes(24).toString("hex");
  writeFileSync(boot.tokenFile, `${token}\n`);
  chmodSync(boot.tokenFile, 0o600);
  return token;
}

export function resolveAuth(boot: Bootstrap): { token: string | null; warning: string | null } {
  if (LOOPBACK.has(boot.bind)) return { token: null, warning: null };
  if (boot.auth) return { token: loadOrCreateToken(boot), warning: null };
  return {
    token: null,
    warning: `WARNING: auth is off (YAGURA_AUTH=off) and the daemon listens on ${boot.bind}:${boot.port}, so anyone who can reach this port can read and change everything yagura manages. Remove YAGURA_AUTH=off to require the token again.`,
  };
}
