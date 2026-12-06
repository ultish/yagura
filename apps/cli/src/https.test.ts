import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const NAME = "yagura.corp.example";
const dir = mkdtempSync(join(tmpdir(), "yagura-tls-"));
const file = (name: string) => join(dir, name);

// A private CA, an intermediate and a leaf for one hostname only: Node trusts none of them, and none covers 127.0.0.1.
beforeAll(() => {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`];
  writeFileSync(file("ca.ext"), "basicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign,cRLSign\n");
  writeFileSync(file("leaf.ext"), `basicConstraints=CA:false\nsubjectAltName=DNS:${NAME}\nextendedKeyUsage=serverAuth\n`);
  openssl("req", "-x509", ...key("root"), "-out", "root.pem", "-days", "2", "-subj", "/CN=test root");
  const issue = (name: string, issuer: string, ext: string) => {
    openssl("req", "-new", ...key(name), "-out", `${name}.csr`, "-subj", `/CN=test ${name}`);
    openssl(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-CA",
      `${issuer}.pem`,
      "-CAkey",
      `${issuer}.key`,
      "-CAcreateserial",
      "-days",
      "2",
      "-extfile",
      ext,
      "-out",
      `${name}.pem`,
    );
  };
  issue("intermediate", "root", "ca.ext");
  issue("leaf", "intermediate", "leaf.ext");
  writeFileSync(file("fullchain.pem"), readFileSync(file("leaf.pem"), "utf8") + readFileSync(file("intermediate.pem"), "utf8"));
  writeFileSync(file("junk.pem"), "this is not a certificate\n");
  writeFileSync(file("empty.pem"), "");
  writeFileSync(file("unreadable.pem"), readFileSync(file("leaf.key")));
  chmodSync(file("unreadable.pem"), 0o000);
}, 30_000);

const tls = () => ({ YAGURA_HTTPS_CERT: file("fullchain.pem"), YAGURA_HTTPS_KEY: file("leaf.key") });

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const homes: NodeJS.ProcessEnv[] = [];

async function newEnv(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YAGURA_") && k !== "NODE_TLS_REJECT_UNAUTHORIZED"));
  const env = { ...inherited, YAGURA_HOME: mkdtempSync(join(tmpdir(), "yagura-https-")), YAGURA_PORT: String(await freePort()), ...extra };
  homes.push(env);
  return env;
}

const yagura = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, out: stdout + stderr }),
    );
  });

afterEach(async () => {
  for (const env of homes.splice(0)) await yagura(env, "stop");
}, 30_000);

// Verifies against the root alone and for the certificate's hostname, as a browser that trusts the private CA would.
function get(env: NodeJS.ProcessEnv, path: string, opts: { token?: string; plain?: boolean } = {}) {
  return new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    const common = {
      host: "127.0.0.1",
      port: Number(env.YAGURA_PORT),
      path,
      agent: false as const,
      headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    };
    const done = (res: IncomingMessage) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"] ?? "", body }));
    };
    const req = opts.plain ? httpRequest(common, done) : httpsRequest({ ...common, ca: readFileSync(file("root.pem")), servername: NAME }, done);
    req.on("error", reject);
    req.end();
  });
}

describe("yagura over HTTPS", () => {
  it("serves the dashboard and API over HTTPS with the full chain, and not over plain HTTP", async () => {
    const env = await newEnv(tls());
    const url = `https://127.0.0.1:${env.YAGURA_PORT}`;

    const started = await yagura(env, "start");
    expect(started).toMatchObject({ code: 0 });
    expect(started.out).toContain(`at ${url}\n`);

    expect(await get(env, "/")).toMatchObject({ status: 200, type: expect.stringContaining("text/html") });
    expect(await get(env, "/api/projects")).toMatchObject({ status: 200, body: "[]" });
    await expect(get(env, "/api/projects", { plain: true })).rejects.toThrow();

    const status = await yagura(env, "status");
    expect(status).toMatchObject({ code: 0 });
    expect(status.out).toContain(`at ${url}\n`);
    expect(status.out).not.toContain("not answering");
    expect(readFileSync(join(env.YAGURA_HOME!, "daemon.log"), "utf8")).toContain(`yagura daemon on https://127.0.0.1:${env.YAGURA_PORT}`);
  }, 60_000);

  it("asks for the token beyond localhost and prints an https sign-in link", async () => {
    const env = await newEnv({ ...tls(), YAGURA_BIND: "0.0.0.0" });

    const started = await yagura(env, "start");
    expect(started).toMatchObject({ code: 0 });
    const token = readFileSync(join(env.YAGURA_HOME!, "token"), "utf8").trim();
    const link = `sign in: https://127.0.0.1:${env.YAGURA_PORT}/?token=${token}`;
    expect(started.out).toContain(link);
    expect((await yagura(env, "status")).out).toContain(link);

    expect((await get(env, "/api/projects")).status).toBe(401);
    expect((await get(env, "/api/projects", { token: "wrong" })).status).toBe(401);
    expect((await get(env, "/api/projects", { token })).status).toBe(200);
    expect((await get(env, `/api/projects?token=${token}`)).status).toBe(200);
  }, 60_000);

  it("reads https_cert and https_key from yagura.yaml, and the environment variables win", async () => {
    const env = await newEnv();
    writeFileSync(join(env.YAGURA_HOME!, "yagura.yaml"), `https_cert: ${file("fullchain.pem")}\nhttps_key: ${file("leaf.key")}\n`);

    expect(await yagura(env, "start")).toMatchObject({ code: 0 });
    expect((await get(env, "/api/projects")).status).toBe(200);
    await yagura(env, "stop");

    const overridden = await yagura({ ...env, YAGURA_HTTPS_CERT: file("junk.pem") }, "daemon");
    expect(overridden.code).toBe(1);
    expect(overridden.out).toContain(`YAGURA_HTTPS_CERT`);
    expect(overridden.out).toContain(file("junk.pem"));
  }, 60_000);

  it("serves plain HTTP when neither is set", async () => {
    const env = await newEnv();

    const started = await yagura(env, "start");
    expect(started).toMatchObject({ code: 0 });
    expect(started.out).toContain(`at http://127.0.0.1:${env.YAGURA_PORT}\n`);
    expect(await get(env, "/api/projects", { plain: true })).toMatchObject({ status: 200, body: "[]" });
    await expect(get(env, "/api/projects")).rejects.toThrow();
  }, 60_000);

  it.each([
    ["only the certificate", () => ({ YAGURA_HTTPS_CERT: file("fullchain.pem") }), /YAGURA_HTTPS_KEY \(https_key\) is not set/],
    ["only the key", () => ({ YAGURA_HTTPS_KEY: file("leaf.key") }), /YAGURA_HTTPS_CERT \(https_cert\) is not set/],
    ["a missing certificate", () => ({ ...tls(), YAGURA_HTTPS_CERT: file("nope.pem") }), /YAGURA_HTTPS_CERT \(https_cert\).*nope\.pem.*ENOENT/],
    ["a missing key", () => ({ ...tls(), YAGURA_HTTPS_KEY: file("nope.key") }), /YAGURA_HTTPS_KEY \(https_key\).*nope\.key.*ENOENT/],
    ["an unreadable key", () => ({ ...tls(), YAGURA_HTTPS_KEY: file("unreadable.pem") }), /YAGURA_HTTPS_KEY \(https_key\).*unreadable\.pem.*EACCES/],
    [
      "a certificate that is not PEM",
      () => ({ ...tls(), YAGURA_HTTPS_CERT: file("junk.pem") }),
      /YAGURA_HTTPS_CERT \(https_cert\).*junk\.pem.*not a valid PEM certificate/,
    ],
    [
      "an empty certificate",
      () => ({ ...tls(), YAGURA_HTTPS_CERT: file("empty.pem") }),
      /YAGURA_HTTPS_CERT \(https_cert\).*empty\.pem.*not a valid PEM certificate/,
    ],
    [
      "a key that is not PEM",
      () => ({ ...tls(), YAGURA_HTTPS_KEY: file("junk.pem") }),
      /YAGURA_HTTPS_KEY \(https_key\).*junk\.pem.*not a valid PEM private key/,
    ],
    ["a key for another certificate", () => ({ ...tls(), YAGURA_HTTPS_KEY: file("root.key") }), /YAGURA_HTTPS_KEY \(https_key\).*does not match/],
  ])(
    "exits naming the setting and the problem for %s",
    async (_, settings, message) => {
      const env = await newEnv(settings());
      const run = await yagura(env, "daemon");
      expect(run.code).toBe(1);
      expect(run.out).toMatch(message);
    },
    30_000,
  );
});
