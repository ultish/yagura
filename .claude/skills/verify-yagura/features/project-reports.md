# Project reports

## Sub-features

- Stuck work appears on the project page. Repeated engine ticks leave linked open conversations and their bell entries alone.
- Daemon startup answers legacy automatic stuck-project report gates with `seen`. The posted reports and unrelated notifications stay available.
- The first andon activation posts a system report and opens a `seen` gate for linked open conversations. Clearing andon answers the project's open stop report gates with `seen`.
- Closing the project posts a system report and opens a `seen` gate for linked open conversations.

## How to get to it (user POV)

Open **Projects** and select a project to see its units. Follow a link under
**Conversations** to read the reports. Open the bell to see pending report gates.
On the project page, use **Ring andon** to stop new agents from starting and
**Clear andon** to let them start again. Select **Close project** and confirm
with **Close project** in the dialog.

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
  the unanswered developer question. The legacy report gate is answered with
  `seen`. The gate list contains zero new report gates, and the bell contains
  the seeded completion, andon, manual report, unit, and lead gates alongside
  the blocked-unit notification.
- `andon-open.json` shows a system report in Watch A beginning
  `**report-proof has stopped (andon):** Review the stop` and a bell
  report gate with the `seen` option. `andon-cleared.json` contains
  that same message and the new and seeded stop gates answered with `seen`.
  The bell no longer lists those gates.
- `completion.json` shows a system report in Watch A beginning
  `**report-proof is done.**` and an open report gate with the `seen` option.

## Gotchas

The driver seeds a recorded planner drain after the units settle, so the
engine can observe the stall without running the planner. It uses a local bare
Git repository and a temporary harness hold, so clearing the andon also
works offline. The first three ticks run explicitly before daemon startup.
The driver rings andon once and closes the project once. The recorder saves
the daemon logs and JSON snapshots with the run.

After **Clear andon**, ringing andon again with the same reason sets the
project's andon reason again. The original stop report stays in the
conversation, and the repeat creates no new report or bell gate.
