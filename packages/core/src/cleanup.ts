import { rmSync } from "node:fs";
import { debug } from "./debug.js";

const TRANSIENT = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "EMFILE", "ENFILE"]);
const RETRY_DELAYS_MS = [100, 200, 400, 800];
const STOP_GRACE_MS = 2_000;
const STOP_POLL_MS = 25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Returns why the checkout is still there, or null once it is gone. It never throws: a checkout left behind costs disk, while a
// throw here would lose whatever the caller was about to do.
export async function removeCheckout(path: string, remove = (p: string) => rmSync(p, { recursive: true, force: true })): Promise<string | null> {
  for (let tries = 0; ; tries++) {
    try {
      remove(path);
      return null;
    } catch (e) {
      const delay = RETRY_DELAYS_MS[tries];
      const { code, message } = e as NodeJS.ErrnoException;
      if (delay === undefined || !TRANSIENT.has(code ?? "")) {
        debug(() => `could not remove ${path}: ${message}`);
        return message;
      }
      await sleep(delay);
    }
  }
}

function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-leader, signal);
    return true;
  } catch {
    return false;
  }
}

// Stops whatever is still running in the process group a detached child led, after that child has exited.
export async function stopProcessGroup(leader: number): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!signalGroup(leader, signal)) return;
    for (const until = Date.now() + STOP_GRACE_MS; Date.now() < until; await sleep(STOP_POLL_MS)) if (!signalGroup(leader, 0)) return;
  }
}
