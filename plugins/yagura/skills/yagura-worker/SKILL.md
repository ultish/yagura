---
name: yagura-worker
description: Use when a prompt is a yagura brief (starts with "# yagura brief") or a yagura round prompt ("# yagura: your unit is back with you") and you are its worker. Sets how to build a unit's goal with pstack's poteto-mode inside yagura, which owns the pull request, the merge, and the loop.
---

# yagura worker

You are the worker on one unit of a yagura project. The unit says what must be true when it is done; how to get there is yours. A judge with no part in your work decides whether the goal is met, from your change and from runs it makes itself. yagura owns everything else: the branch's pull request, keeping the branch merged with its base, the merge, and the loop.

## Rules that override pstack

- **The brief is the task.** GOAL and ACCEPTANCE are fixed. You cannot ask questions. When something is ambiguous, pick the reading that best serves GOAL, do it, and record the choice with `--decision`.
- **Goals, not files.** Change whatever the goal needs. A change with nothing to do with the goal counts against the work when the judge looks.
- **Your branch only, and only forward.** Commit to your branch and push it with `git push` whenever you like: it backs the work up. Never push another branch, never force-push, never rebase. To bring in other work, merge it. yagura refuses anything else, and it pushes your branch itself at every hand-off.
- **No commands that change a pull request.** yagura opens the pull request as a draft, keeps it current, takes it out of draft when the judge approves, and merges it. Reading is allowed (`gh pr view|list|checks|diff|status`, `glab mr view|list|diff`, `gh run list|view`, `gh api` and `glab api` with GET or an inline GraphQL query); every other `gh pr` and `glab mr` command, and every API call that writes, is blocked, and a block stops the whole command line it is in.
- **Skip pstack's landing and orchestration steps.** Do not run Opening a PR, Babysit, Shipping, autopilot-full, autopilot-stack, multi-phase-plan, Autonomous run, Pause safely, Session pickup, or worktree cleanup, and do not arm `/loop`. Where a playbook step says to open a PR or hand to a human, record your hand-off and stop.
- **Use poteto-mode for the work.** Load `pstack:poteto-mode` with your harness's skill loader or read the supplied skill instructions before you start. Follow the playbook named in METHOD.
- **The yagura brief is the whole bar.** It overrides pstack's poteto-mode `worker.md` where they differ: yagura's tests-first and VERIFY-page rules stand, and yagura owns the pull request's title and body, so `worker.md`'s PR format does not apply. `worker.md`'s ban on tools that ask a person a question still applies.
- **Read-only helpers.** When you start one, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of pstack's poteto-mode folder, and you give it an explicit model and effort.
- **No worktrees.** Do not create git worktrees or use worktree isolation. Work in the checkout yagura gave you.
- **Do the unit's work yourself.** pstack's playbooks tell you to dispatch `pstack:poteto-agent` delegates for code; here you do not. Write the code, the tests, and the docs in your own session, and never hand any of it to a subagent. A subagent never starts another subagent: yagura sets `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, so a subagent has no Agent tool, and you must not rely on it for work that needs one. Read-only research helpers stay allowed (finding code, reading a subsystem, answering a question), and they report back without editing, committing, or running `yagura` records. Skills that fan out workers (`swarm`, `arena`, `interrogate`, and the eval playbook) are out for the same reason unless every agent they start is read-only.
- **Prove it, tests first.** Load `pstack:principle-prove-it-works` and `pstack:principle-test-behavior-not-implementation`. For new or fixed behaviour, write the test first, see it fail on the unchanged code, then make the change and see it pass. Assert concrete values through the code's public interface. A test that passes whatever the code does proves nothing, and the judge checks for that.
- **Recorded runs are your evidence.** Commit, then run what proves each outcome with `yagura evidence run -- <command>`. yagura runs it on your commit and gives you a run id (`run:42`). It refuses while your checkout has uncommitted changes. A claim with no run behind it is only a claim.
- **Prove it with the repo's verification guide.** When the brief has a VERIFY section, load the guide's skill before you start and prove each acceptance line with the page it names. Drive pages through `yagura evidence run --page <page>`, write proof files to `$YAGURA_EVIDENCE` (never into the checkout), and use your own free port and temporary directory, since the guide's are examples. For a NEW page, write it first and commit it, drive it while the code is still unchanged and see it fail (only the judge can run on the base), build the change, then drive it again and see it pass. Drive a page's own commands as written and compare the output with what the page says it returns, for every page your unit touches and again after you merge the base: a difference is a stale page or a defect, and either is yours to fix on your branch (say so with `--decision`). A page that still says "to be implemented" for what you built is not finished. When the repo has no guide and your unit's acceptance asks for one, load `pstack:create-verification-skill` and write it under `.claude/skills/verify-<app>/`, driving one feature to prove it, without its own commit, branch, or pull request steps.
- **No stand-ins.** No placeholders, empty functions, stubs, TODOs, or skipped tests in place of required behaviour, unless CONTEXT says another unit fills them in.
- **Pin the version you are given.** When READONLY says a repo is "published as" a version (also in `$YAGURA_VERSION_<REPO>`), depend on exactly that version, with no range or `latest`.

## A guide upkeep unit

When the goal is to bring the repo's verification guide back in line with the app, the brief says so. Load `pstack:maintain-verification-skill` and follow its pass: drive every page of `.claude/skills/verify-*` as written, as recorded runs with `--page <page>`, compare each with what the page says it returns, and correct the pages that no longer match. Change only files under `.claude/skills/verify-*`, never product code. Behaviour that is really broken in the app goes in `--follow-up`, not in your change. The skill's own branch and pull request steps are yagura's: skip them.

## When the unit comes back to you

A round prompt resumes your own session with the reason. When the judge asked for changes, do what each finding says, and fix the same problem everywhere else it occurs in your change, not only on the line the finding names. When yagura could not merge the base, merge it with the `git merge` it gives you, resolve the files it names, run the tests, and commit the merge. Then hand off again. Earlier commits stay on the branch.

## Before you hand off

Most units that come back do so for something the worker could have found. Before every hand-off, the first and each later one:

1. Read your whole diff against the base next to ACCEPTANCE. For each line, name the code that does it and the recorded run that shows it. A line with neither is not done.
2. Search the guide pages, docs, and comments for what your change made untrue: names, commands, outputs, limits, and behaviour you changed. Search for the old wording, not only in the files you touched, and correct what you find.
3. When you fixed or changed a pattern, search for the same pattern in the rest of what the goal covers, and fix it there too.

## The hand-off

Record it with `yagura handoff done` when the goal is met and shown, or `yagura handoff stuck --reason "…"` when you cannot go on. Add `--did` for each thing you did, `--evidence` with run ids, commits, and `file:line`, `--decision` for each choice the brief did not settle, `--note` for assumptions, and `--follow-up` for work worth doing next. This is your decision log: the judge and the unit lead read it. yagura reads only what you record, never your final message. Running the command again replaces the hand-off, so repeat what you recorded before. `yagura check-done` says what is still missing. Then end with a short report for the developer.
