import { clip, debug, debugOn } from "./debug.js";
import { logCmdPath, logStderrPath } from "./paths.js";

const SILENCE_MS = 5_000;
const STDERR_LINE = 200;
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD/i;
const CREDENTIAL_NAME = /HEADERS|AUTH/i;
const URL_USERINFO = /[a-z][\w+.-]*:\/\/([^/\s]+)@[^\s]*/gi;
// Masking anything shorter would blank ordinary text such as a flag set to "1".
const SECRET_MIN = 4;
// Shorter stderr lines are too likely to be in the prompt by chance to count as an echo of it.
const ECHO_MIN = 24;

export interface AgentTrace {
  starting(cmd: string, resume: string | undefined): void;
  spawned(pid: number | undefined): void;
  stdout(): void;
  event(name: string): void;
  stderr(chunk: string): void;
  exited(code: number | null, signal: NodeJS.Signals | null): void;
  say(line: string): void;
  clean(text: string): string;
  close(): void;
}

// Every value the session adds, and the parts of the daemon's own environment that carry credentials. A harness may print a part
// of a value alone (a header's value, a URL's password), so those are listed too. Longest first, so no part breaks up a whole.
function hiddenValues(session: Record<string, string>, inherited: Record<string, string | undefined>): string[] {
  const hidden = Object.values(session).flatMap((v) => v.split("\n"));
  for (const [name, value] of Object.entries(inherited)) {
    if (!value) continue;
    for (const line of value.split("\n")) {
      if (SECRET_NAME.test(name)) hidden.push(line);
      if (CREDENTIAL_NAME.test(name)) hidden.push(line, line.slice(line.indexOf(":") + 1), line.split(/\s+/).at(-1)!);
      for (const [url, userinfo] of line.matchAll(URL_USERINFO)) {
        const colon = userinfo!.indexOf(":");
        hidden.push(url, userinfo!, colon < 0 ? "" : userinfo!.slice(colon + 1));
      }
    }
  }
  return [...new Set(hidden.map((v) => v.trim()).filter((v) => v.length >= SECRET_MIN))].sort((a, b) => b.length - a.length);
}

// What one harness process does, as debug lines. It never quotes the prompt: stderr is the harness's own words, so lines that
// repeat the prompt are blanked and hidden environment values are masked before they are clipped.
export function agentTrace(t: {
  who: string;
  logPath: string;
  prompt: string;
  stdin: string;
  session: Record<string, string>;
  inherited: Record<string, string | undefined>;
}): AgentTrace {
  const secrets = hiddenValues(t.session, t.inherited);
  const say = (line: string) => debug(() => `${t.who}: ${line}`);
  const clean = (text: string) => {
    const line = text.trim();
    if (line.length >= ECHO_MIN && (t.stdin.includes(line) || t.prompt.includes(line))) return "(repeats the prompt; not shown)";
    return clip(
      secrets.reduce((s, secret) => s.replaceAll(secret, "***"), line),
      STDERR_LINE,
    );
  };
  let pid: number | undefined;
  let began = Date.now();
  let heard = began;
  let reported = began;
  let wrote = false;
  let last = "";
  let gone = false;
  let timer: NodeJS.Timeout | null = null;
  const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
  const close = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  return {
    say,
    clean,
    close,
    starting: (cmd, resume) => say(`starting ${cmd} (${resume ? `resumes session ${resume}` : "new session"}); log ${t.logPath}`),
    spawned: (child) => {
      if (child === undefined) return;
      pid = child;
      began = heard = reported = Date.now();
      say(`agent process started, pid ${pid}; log ${t.logPath}, stderr ${logStderrPath(t.logPath)}, command ${logCmdPath(t.logPath)}`);
      if (!debugOn()) return;
      timer = setInterval(() => {
        const now = Date.now();
        if (now - Math.max(heard, reported) < SILENCE_MS) return;
        reported = now;
        const state = gone ? `pid ${pid} exited but its output is still open` : `still waiting on pid ${pid}`;
        const after = wrote ? `, last output: ${last || "unparsed line"}` : ", nothing on stdout yet";
        say(`${state}: no output for ${seconds(heard)} s (${seconds(began)} s since start${after}); log ${t.logPath}`);
      }, 500);
      timer.unref();
    },
    stdout: () => {
      heard = Date.now();
      if (!wrote) say(`first output after ${seconds(began)} s`);
      wrote = true;
    },
    event: (name) => {
      last = name;
    },
    stderr: (chunk) => {
      heard = Date.now();
      if (debugOn()) for (const line of chunk.split("\n")) if (line.trim()) say(`stderr: ${clean(line)}`);
    },
    exited: (code, signal) => {
      gone = true;
      if (pid === undefined) return;
      say(`pid ${pid} ${signal ? `killed by signal ${signal}` : `exited with code ${code}`} after ${seconds(began)} s; log ${t.logPath}`);
    },
  };
}
