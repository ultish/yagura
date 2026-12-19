import { existsSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
  acquireDaemonLock,
  builtinAdapters,
  Engine,
  debug,
  layout,
  loadBootstrap,
  openStore,
  setDebug,
  type Bootstrap,
  importSpecFiles,
  importStandingFiles,
  importTemplateFiles,
  moveHomeLayout,
  resolveLegacyStalledReportGates,
} from "@yagura/core";
import { daemonLog } from "./log.js";
import { resolveAuth } from "./auth.js";
import { createApp } from "./server.js";
import { loadTls } from "./tls.js";

export { createApp } from "./server.js";

export async function startDaemon(cli: string[], opts: { debug?: boolean } = {}): Promise<void> {
  const boot = loadBootstrap();
  const tls = loadTls(boot);
  const db = openStore(layout(boot).db);
  const release = acquireDaemonLock(boot);
  for (const line of await moveHomeLayout(db, boot).catch((e) => {
    release();
    throw e;
  }))
    console.log(`moved ${line}`);
  resolveLegacyStalledReportGates(db);
  const { token, warning } = resolveAuth(boot);
  const log = daemonLog(layout(boot).daemonLog);
  if (warning) log(warning);
  if (opts.debug) {
    setDebug(log);
    debug(
      `debug logging on: external commands (git, gh, glab), agent processes (start, output, silence, stderr, exit) and watchman turns, evidence runs, every API change, failure or slow read, and quiet background polls`,
    );
  }
  for (const path of importStandingFiles(db, boot)) log(`moved ${path} into the store (Prompts page notes)`);
  for (const path of importSpecFiles(db, boot)) log(`moved ${path} into the store (the project's spec page)`);
  const templates = importTemplateFiles(db, boot);
  for (const path of templates.moved) log(`moved ${path} into the store (Environments page, Templates)`);
  for (const why of templates.refused) log(`left ${why}`);
  const engine = new Engine({ db, boot, adapters: builtinAdapters, cli }, { log });
  const stale = engine.recoverOrphanTurns();
  if (stale) log(`ended ${stale} watchman turn(s) left running by a previous process`);
  const webDir = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const app = createApp({ db, boot, token, cli, webDir: existsSync(join(webDir, "index.html")) ? webDir : null });
  const server = serve({
    fetch: app.fetch,
    hostname: boot.bind,
    port: boot.port,
    ...(tls ? { createServer, serverOptions: tls } : {}),
  });
  log(
    `yagura daemon on ${tls ? "https" : "http"}://${boot.bind}:${boot.port}${webDir && existsSync(join(webDir, "index.html")) ? "" : " (API only; build apps/web for the dashboard)"}${token ? ` (token in ${boot.tokenFile})` : ""}, home ${boot.home}`,
  );

  const abort = new AbortController();
  const shutdown = () => {
    if (abort.signal.aborted) return;
    log("shutting down: stopping running agents");
    abort.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await engine.runForever(abort.signal);
  } finally {
    server.close();
    release();
    db.close();
    log("stopped");
  }
}
