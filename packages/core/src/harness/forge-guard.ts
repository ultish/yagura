// yagura opens, changes and merges pull requests; an agent may only read them. The subcommands listed are the ones that read:
// anything else, a subcommand a later gh or glab adds included, is refused.
export const FORGE_READS = {
  gh: { group: "pr", reads: ["view", "list", "ls", "checks", "diff", "status"] },
  glab: { group: "mr", reads: ["view", "show", "list", "ls", "diff", "approvers", "issues"] },
} as const;

const GH_WRITES = "create new edit ready merge close reopen comment review lock unlock update-branch revert checkout co".split(" ");
const GLAB_WRITES = "create new for update merge accept approve revoke rebase close reopen delete note todo subscribe unsubscribe checkout".split(" ");

// Claude's own deny rules match a command only by how it starts, so `gh pr -R o/r merge` slips past them, and they never say which
// part of a long command was refused. The hook does both; these stay for a developer whose settings turn hooks off.
export const PR_DENIED_TOOLS = [...GH_WRITES.map((v) => `Bash(gh pr ${v}:*)`), ...GLAB_WRITES.map((v) => `Bash(glab mr ${v}:*)`)];

const GUARD = String.raw`import { readFileSync } from "node:fs";
const FORGES = ${JSON.stringify(FORGE_READS)};
const command = String(JSON.parse(readFileSync(0, "utf8")).tool_input?.command ?? "");

// Splits a shell command into its simple commands' words, so that text inside quotes, comments and heredocs is not read as a command.
function split(text) {
  const src = text.replace(/(?<!<)<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=\n|$)/g, "$3");
  const segments = [[]];
  const nested = [];
  let word = null;
  const end = () => {
    if (word !== null) segments.at(-1).push(word);
    word = null;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      i++;
      if (src[i] !== "\n") word = (word ?? "") + (src[i] ?? "");
    } else if (c === "'") {
      const close = src.indexOf("'", i + 1);
      const stop = close < 0 ? src.length : close;
      word = (word ?? "") + src.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      let quoted = "";
      for (i++; i < src.length && src[i] !== '"'; i++) quoted += src[i] === "\\" ? src[++i] ?? "" : src[i];
      for (const m of quoted.matchAll(/\$\(([\s\S]*)\)|\x60([^\x60]*)\x60/g)) nested.push(m[1] ?? m[2]);
      word = (word ?? "") + quoted;
    } else if (c === "#" && word === null) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (/\s/.test(c) && c !== "\n") end();
    else if (/[;&|()\n\x60]/.test(c)) {
      end();
      segments.push([]);
    } else word = (word ?? "") + c;
  }
  end();
  return { segments, nested };
}

function blocked(text, depth = 0) {
  if (depth > 5) return null;
  const { segments, nested } = split(text);
  for (const words of segments) {
    for (let k = 0; k < words.length; k++) {
      if (/^-\w*c$/.test(words[k]) && words.slice(0, k).some((w) => /(?:^|\/)(?:ba|z|da)?sh$/.test(w))) nested.push(words[k + 1] ?? "");
      if (words[k] === "eval") nested.push(words.slice(k + 1).join(" "));
      const bin = words[k].split("/").at(-1);
      if (!Object.hasOwn(FORGES, bin) || words.includes("--help")) continue;
      const { group, reads } = FORGES[bin];
      let at = k + 1;
      const next = () => {
        while (words[at]?.startsWith("-")) at += /^(?:-R|--repo|--hostname)$/.test(words[at]) ? 2 : 1;
        return words[at++];
      };
      const first = next();
      if (bin === "gh" && first === "co") return "gh co";
      if (first !== group) continue;
      const verb = next();
      if (verb !== undefined && !reads.includes(verb)) return bin + " " + group + " " + verb;
    }
  }
  for (const inner of nested) {
    const found = blocked(inner, depth + 1);
    if (found) return found;
  }
  return null;
}

const refused = blocked(command);
const push = /(?:^|[\s/;&|()])git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+[^\s]+\s+|--[^\s]+\s+)*push(?=$|[\s;&|()])/;
const mode = process.argv[1];
if (refused) {
  process.stderr.write(
    "yagura blocked '" + refused + "': only yagura opens, changes or merges pull requests. Nothing in this command ran, so run the rest again without it. " +
      "Reading is allowed: gh pr " + FORGES.gh.reads.join("|") + ", gh run list|view, glab mr " + FORGES.glab.reads.join("|") + ", glab ci list|get.\n",
  );
  process.exitCode = 2;
} else if (mode !== "forge" && push.test(command.replace(/["']/g, "")) && !(mode === "worker" && command.trim() === "git push")) {
  process.stderr.write("Yagura owns forge operations. Workers can use plain git push to back up their assigned branch.\n");
  process.exitCode = 2;
}
`;

// "forge" checks pull request commands only, for a harness whose own rules already decide who may push.
export function forgeGuardCommand(mode: "forge" | "worker" | "read-only"): string {
  return `node --input-type=module -e '${GUARD.replace(/'/g, `'\\''`)}' ${mode}`;
}
