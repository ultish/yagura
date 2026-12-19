# Project reports

## Sub-features

- Stuck work appears on the project page. Repeated engine ticks leave linked open conversations and their bell entries alone.
- Daemon startup clears legacy automatic stuck-project report gates. The posted reports and unrelated notifications stay available.
- Closing a project or raising its andon posts a report in linked open conversations. Clearing the andon resolves its report gate.

## How to get to it (user POV)

Open **Projects** and select a project to see its units and linked conversations.
Open a linked conversation to read its reports. Open the bell to see its pending
report gates. Use the project's andon control to stop or resume the project.
Select **Close project** to close it.

## Driving it with curl

From the repository root, run the following on a clean commit.

```sh
yagura evidence run --page project-reports -- sh -c 'pnpm install --frozen-lockfile && pnpm -r build && node "${PWD%.base}/.claude/skills/verify-yagura/scripts/project-reports.mjs"'
```

For a judge's base drive, add `--at base` before `--`. The same driver runs
from the judge's head checkout against the base checkout's build.

Expect exit 0 and only `PASS` results from the driver. Compare the captured
JSON responses with these values.

- `first-start.json` and `second-start.json` show an active project with U1
  stuck and U2 dropped. Three fresh linked conversations each have zero
  messages. The history conversation has the original system message and
  the unanswered developer question. The gate list contains zero new stuck
  reports, and the bell contains only the seeded completion, andon, manual report, unit,
  and lead gates alongside the blocked-unit notification.
- `andon-open.json` shows a system report beginning
  `**report-proof has stopped (andon):** Review the stop` and a bell
  report gate with the `seen` option. `andon-cleared.json` contains
  that same message and the gate answered with `seen`. The bell no longer lists
  that gate.
- `completion.json` shows a system report beginning
  `**report-proof is done.**` and an open report gate with the `seen` option.

## Gotchas

The driver seeds a recorded planner drain after the units settle, so the
engine can observe the stall without running the planner. It uses a local bare
Git repository and a temporary harness hold, so clearing the andon also
works offline. The first three ticks run explicitly before daemon startup.
The dashboard's project, conversation, and bell data come from the recorded
HTTP responses. Daemon logs and snapshots survive cleanup in
`$YAGURA_EVIDENCE`.
