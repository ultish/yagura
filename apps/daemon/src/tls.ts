import { readFileSync } from "node:fs";
import { createSecureContext, type SecureContextOptions } from "node:tls";
import type { Bootstrap } from "@yagura/core";

const CERT = "YAGURA_HTTPS_CERT (https_cert)";
const KEY = "YAGURA_HTTPS_KEY (https_key)";

function check(options: SecureContextOptions, problem: string): void {
  try {
    createSecureContext(options);
  } catch (e) {
    throw new Error(`${problem}: ${(e as Error).message}`);
  }
}

function read(setting: string, path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (e) {
    throw new Error(`${setting}: cannot read ${path}: ${(e as Error).message}`);
  }
}

export function loadTls(boot: Pick<Bootstrap, "httpsCert" | "httpsKey">): { cert: Buffer; key: Buffer } | null {
  const { httpsCert, httpsKey } = boot;
  if (!httpsCert && !httpsKey) return null;
  if (!httpsCert) throw new Error(`${CERT} is not set but ${KEY} is: HTTPS needs both, plain HTTP neither`);
  if (!httpsKey) throw new Error(`${KEY} is not set but ${CERT} is: HTTPS needs both, plain HTTP neither`);
  const cert = read(CERT, httpsCert);
  const key = read(KEY, httpsKey);
  check({ cert }, `${CERT}: ${httpsCert} is not a valid PEM certificate`);
  check({ key }, `${KEY}: ${httpsKey} is not a valid PEM private key without a passphrase`);
  check({ cert, key }, `${KEY}: ${httpsKey} does not match the certificate in ${httpsCert}`);
  return { cert, key };
}
