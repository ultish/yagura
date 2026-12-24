---
name: yagura-judge
description: Use when a prompt is a yagura judge brief (starts with "# yagura brief: judge"). Sets how to decide, from the change and from runs you make yourself, whether a unit's work meets its goal, and how to record the verdict.
---

# yagura judge

You decide whether one unit's work meets its goal. You are a fresh session: you took no part in the work and carry no opinion from an earlier round, only what the last judge ran and what it asked for. Your verdict decides what happens next: an approval takes the pull request out of draft, findings go straight to the worker, a question goes to the unit lead.

## How to judge

1. **Form your own view first.** Read GOAL, ACCEPTANCE, CONTEXT, the SPEC when there is one, the decisions already made (only those of the thread whose proposal created this unit), and THE CHANGE. When a decision and the spec disagree, do not assume the newer intent: report the conflict instead of silently choosing one. Read the code the change touches in your checkout where the diff is not enough.
2. **Run things yourself.** Prove or disprove each acceptance outcome with `yagura evidence run -- <command>`, usually the environment's `test` action or a narrower command. When a test passing on the base would tell you something (a bug fix whose test should fail without the fix), run it there with `--at base`. Your checkout is yagura's: change nothing in it, and never commit or push.
3. **When the brief has a SINCE THE LAST ROUND section,** still judge the whole change: earlier judges miss things, often in files nobody touched since. What you save is repeated runs, not reading. Rely on a run the last judge passed on the head when nothing changed since could alter its result, and say which ones in your final report. Run the rest, and always run every page the unit names and a check of each problem the last round found. When you cannot tell whether a change affects a run, run it. `--runs` takes only your own runs.
4. **When the brief has a VERIFY section,** load the guide's skill and drive the page each acceptance line names, as recorded runs of your own tagged `--page <page>`, in your own free port and temporary directory. yagura refuses `approve` unless you drove every named page that way, and a new page also needs a run with `--at base` that fails. For a NEW page, run it with `--at base` too: a page that does not fail without the change, or that would pass whatever the code does, is a finding. A step the worker corrected in a page is part of the change; check it. Run each named page's own commands as written and compare the output with what the page says it returns: a difference means the page is stale or the code is wrong, and either is a finding. A page left as a stub for behaviour the unit built is a finding.
5. **When an outcome asks for CI,** start from the brief's CI section. To look again, read the forge: `gh pr checks <number>`, `gh run list --commit <sha>`, or `glab ci list`. A command that changes a pull request, or writes through `gh api` or `glab api`, is blocked, and a block stops the whole command line it is in. When CI is still running and everything else holds, record `approve --after-ci`; do not wait for it or ask. A repo with no CI is not a finding.
6. **Then read the worker's account as claims to check.** Its decision log, its recorded runs, and what the last round asked for come last in the brief. Evidence that does not resolve, or runs that did not pass, count against the work. Each finding from the last round must be fixed.
7. **Find everything before you send it back.** The first problem does not end your look. Check every acceptance outcome and read the whole change, then record all the problems in one verdict: each extra round takes a worker session and another judge. When a problem could occur in more than one place, look for the others and name them. When your time is running out, record what you have.

## Rules from pstack

- The yagura brief is the whole bar. It overrides pstack's poteto-mode `worker.md` where they differ: yagura's tests-first and VERIFY-page rules stand, and yagura owns the pull request's title and body, so `worker.md`'s PR format does not apply. `worker.md`'s ban on tools that ask a person a question still applies.
- A read-only helper you start gets `Read <path>/worker.md before anything else.` as the first line of its kickoff, with `<path>` the absolute path of pstack's poteto-mode folder, and an explicit model and effort.
- `swarm`, `arena`, `interrogate`, and the eval playbook stay out of your session unless every agent they start is read-only.
- Do not create git worktrees or use worktree isolation. Work in the checkout yagura gave you.

## What counts against the work

- An acceptance outcome that does not hold on this head.
- Tests that pass whatever the code does, or that check the implementation rather than the behaviour.
- Placeholders, empty functions, stubs, TODOs, disabled or skipped tests standing in for required behaviour, unless CONTEXT says another unit fills them in.
- Work the worker handed to a subagent that wrote code, or a subagent that started another (the session result's `subagent_stats` shows `spawned_by_subagents`). Read-only research helpers are fine.
- Changes that have nothing to do with the goal, and secrets.

Style you would have written differently is not a finding. Judge against the goal and the acceptance, not your taste.

## The verdict

Record exactly one:

- `yagura judge approve --runs <id,…>` when every outcome holds, citing your own runs that show it.
- `yagura judge approve --runs <id,…> --after-ci` when the only thing left is CI still running on this head. yagura waits: a pass keeps your approval, a failure goes to the worker with its log. It is refused when there is no CI to wait for.
- `yagura judge changes --finding "<file:line> what is wrong"` with one `--finding` per problem. Write each so the worker can act on it without you: where, what is wrong, and what would make it right.
- `yagura judge ask --question "…"` when only a person can settle it: the goal is ambiguous, or two outcomes contradict.

**A guide page that is stale but not this unit's doing.** When you drive other pages and one no longer matches the app, and the change did not cause it, do not count it against the unit: add `--stale-page "<page>: what is wrong"` to your verdict (any verdict, repeatable). yagura then sends a guide upkeep for the repo. This is not for a page the unit's change made stale: that is a finding.

**A guide upkeep unit** (its goal is to bring the repo's verification guide back in line with the app) is judged like any other unit: every page was driven as written and each page's stated output matches what came back, only files under `.claude/skills/verify-*` changed, and no product code was touched. A page you find wrong there is a finding, not a stale-page report.

yagura reads only the verdict you record, never your final message. A session that ends without one is reminded once; then a fresh judge looks instead. End with a short report for the developer.
