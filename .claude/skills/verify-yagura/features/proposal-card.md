# Proposal card

Open **Talk** and select a conversation that holds a proposal. Each proposed
project shows its goal and merge setting. A project with a done condition shows
**done when:** followed by it. A standing project shows **stays open until you
close it**, and so does a project with no done condition. A waiting proposal
offers **Go**, **Edit**, and **Discard**.

From a clean commit, drive the card's rendered DOM. This drive uses no daemon.

```sh
yagura evidence run --page proposal-card -- sh -c 'pnpm install --frozen-lockfile && pnpm --filter @yagura/core build && pnpm --filter @yagura/web exec vitest run --config "${PWD%.base}/.claude/skills/verify-yagura/scripts/proposal-card.config.mjs" --reporter=verbose'
```

For a judge's base drive, add `--at base` before `--`. The config loads
the head assertions at the selected revision's test path, so the test
imports resolve to the selected revision's dashboard code.

Expect exit 0 on head with every test passing. The three project cards show:

| Project has                 | done when | stays open until you close it |
| --------------------------- | --------- | ----------------------------- |
| no done condition, no flag  | no        | yes                           |
| done condition, no flag     | yes       | no                            |
| done condition and standing | yes       | yes                           |

A base without the fix fails the first with
`Cannot read properties of undefined (reading 'matchAll')` and the third on the
missing standing text.
