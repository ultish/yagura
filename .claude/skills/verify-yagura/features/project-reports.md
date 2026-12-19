# Project reports

## Sub-features

- Stuck work appears on the project page. Repeated engine ticks leave linked open conversations and their bell entries alone.
- Daemon startup answers legacy automatic stuck-project report gates with `seen`. The posted reports and unrelated notifications stay available.
- Each andon activation after a clear posts a system report and opens a fresh `seen` gate in each linked open conversation, even when the reason is identical. Ticks and daemon restarts leave those counts unchanged for an uninterrupted stop. Clearing andon answers the project's open stop report gates with `seen` and preserves the messages.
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
  messages. The history conversation has the legacy stuck report, the other
  project's existing stop report, and the unanswered developer question. The legacy report gate is answered with
  `seen`. The gate list contains zero new report gates, and the bell contains
  the seeded completion, andon, manual report, unit, and lead gates alongside
  the other project's original stop gate and the blocked-unit notification.
- `andon-open.json` shows one system message in each of the four linked
  conversations beginning `**report-proof has stopped (andon):** Review the stop`.
  Each has its own bell report gate with the `seen` option. The bell also
  contains a seeded stop gate. `andon-cleared.json` shows those stop gates
  answered with `seen` and removed from the bell. Watch A retains its report.
- `andon-rerung.json` shows two system stop messages per conversation with
  the same headline and distinct IDs. Four fresh open gates with the `seen`
  option link to the second set of messages. The gate list has nine stop gates
  including the seeded gate. `andon-restarted.json` matches that snapshot
  after the daemon restarts and ticks again.
- `andon-cleared-again.json` retains both sets of messages. The second set
  of gates is answered with `seen` and absent from the bell. The other
  project's report and gate in the shared history conversation match
  `other-andon.json` after both reactivation and clearing.
- `completion.json` shows a system report in Watch A beginning
  `**report-proof is done.**` and an open report gate with the `seen` option.

## Gotchas

The driver seeds a recorded planner drain after the units settle, so the
engine can observe the stall without running the planner. It uses a local bare
Git repository and a temporary harness hold, so clearing the andon also
works offline. The first three ticks run explicitly before daemon startup.
The driver rings andon twice with the same reason and clears it after each
activation. It restarts the daemon while the second stop is active. The
recorder saves the daemon logs and JSON snapshots with the run.
