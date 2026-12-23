import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { forgeGuardCommand } from "./forge-guard.js";

const run = (command: string, mode: "forge" | "worker" | "read-only" = "forge") => {
  const r = spawnSync("sh", ["-c", forgeGuardCommand(mode)], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8" });
  return { code: r.status, why: r.stderr };
};

describe("the pull request guard", () => {
  it.each([
    "git status --short; gh pr list --state all --limit 8 --json number; gh run list --limit 10",
    "gh pr view 60 --json mergeable,statusCheckRollup --jq .mergeable",
    "gh pr -R o/r checks 60",
    "gh pr merge --help",
    "gh run view 123 -R o/r --json jobs",
    "glab mr view 4 && glab mr diff 4; glab ci list",
    'git commit -m "stop agents running gh pr merge"',
    "rg 'gh pr merge|glab mr merge' src",
    "cat > notes.md <<'EOF'\ngh pr merge 5\nEOF\nls",
    "ls # gh pr merge 5",
    "gh api repos/o/r/pulls/5 --jq .state",
    "gh api --paginate -H 'Accept: application/json' repos/o/r/commits/abc/check-runs",
    "gh api -X GET search/issues -f q='is:pr merge'",
    'gh api graphql -F n=5 -f query=\'query($n: Int!) { repository(owner: "o", name: "r") { pullRequest(number: $n) { state } } }\'',
    "glab api projects/1/merge_requests/4/pipelines",
  ])("lets through %j", (command) => {
    expect(run(command)).toEqual({ code: 0, why: "" });
  });

  it.each([
    ["gh pr merge 5 --merge", "gh pr merge"],
    ["git status; gh pr create --fill", "gh pr create"],
    ["gh pr -R o/r merge 5", "gh pr merge"],
    ["gh --repo o/r pr ready 5", "gh pr ready"],
    ["/opt/homebrew/bin/gh pr close 5", "gh pr close"],
    ["GH_TOKEN=x timeout 30 gh pr comment 5 -b hi", "gh pr comment"],
    ["gh 'pr' \"merge\" 5", "gh pr merge"],
    ["bash -lc 'cd x && gh pr edit 5'", "gh pr edit"],
    ['echo "$(gh pr reopen 5)"', "gh pr reopen"],
    ["cat <<EOF && gh pr merge 5\nhi\nEOF", "gh pr merge"],
    ["gh co 5", "gh co"],
    ["gh pr some-new-verb 5", "gh pr some-new-verb"],
    ["glab mr accept 4", "glab mr accept"],
    ["glab mr note 4 -m hi", "glab mr note"],
    ["gh api repos/o/r/pulls -f title=x -f head=b -f base=main", "gh api POST"],
    ["gh api -X PUT repos/o/r/pulls/5/merge", "gh api PUT"],
    ["gh api repos/o/r/pulls/5 -XPATCH", "gh api PATCH"],
    ["gh api --method=delete repos/o/r/git/refs/heads/b", "gh api DELETE"],
    ["gh api -iXPUT repos/o/r/pulls/5/merge", "gh api PUT"],
    ["gh api --hostname ghe.example repos/o/r/pulls --input body.json", "gh api POST"],
    ["gh api -X $METHOD repos/o/r/pulls/5/merge", "gh api $METHOD"],
    ["gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'", "gh api graphql"],
    ["gh api graphql -f query='query A { viewer { login } } mutation B { x }'", "gh api graphql"],
    ["gh api graphql -F query=@merge.graphql", "gh api graphql"],
    ['gh api graphql -f query="$QUERY"', "gh api graphql"],
    ["git status && glab api --method PUT projects/1/merge_requests/4/merge", "glab api PUT"],
    ["glab api projects/1/merge_requests --form title=x", "glab api POST"],
  ])("blocks %j and names what it blocked", (command, named) => {
    const r = run(command);
    expect(r.code).toBe(2);
    expect(r.why).toContain(`yagura blocked '${named}`);
  });

  it("leaves pushes to the harness in forge mode, and lets only a worker's plain push through in the others", () => {
    expect(run("git push").code).toBe(0);
    expect(run("git push", "worker").code).toBe(0);
    expect(run("git push --force", "worker").code).toBe(2);
    expect(run("git push", "read-only").code).toBe(2);
    expect(run("gh pr view 5", "read-only").code).toBe(0);
  });
});
