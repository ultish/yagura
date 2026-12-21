# Unit Agents tab

Open a unit's detail page and select **Agents**. Every run is visible on
opening the tab, including when the browser saved the former Finished
section as collapsed. Each row shows its outcome and links to agent details.
The time order control sorts the whole list.

From a clean commit, drive the dashboard's rendered DOM with two unit story
fixtures. This drive uses no daemon.

```sh
yagura evidence run --page unit-agents -- sh -c 'pnpm install --frozen-lockfile && pnpm --filter @yagura/core build && pnpm --filter @yagura/web exec vitest run src/pages/ClosedLists.test.tsx -t "shows all runs immediately on the Agents tab" --reporter=verbose'
```

Expect exit 0 and both scenario tests to pass. With the legacy preference
set to closed, the mixed unit shows these link and outcome pairs in order:

| Link   | Outcome               |
| ------ | --------------------- |
| `/a/1` | queued                |
| `/a/2` | changes               |
| `/a/3` | done                  |
| `/a/4` | stopped · not counted |

The finished-only unit shows the last two pairs. Neither unit requires a
Finished disclosure. Changing the time order reverses each list.
