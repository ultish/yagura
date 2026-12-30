# Lost connection

A background refresh that fails outright or is cut off partway through a reply
leaves the page showing what it had, with the header menu saying `daemon
unreachable`, and the page catches up by itself once the daemon is reachable.
A page whose live stream dropped catches up when the stream reconnects.

From a clean commit, drive the built dashboard in headless Chrome at iPhone
size (390×844, touch). The driver starts its own daemon on a temporary home and
a free port, with a proxy in front of it that ends API replies halfway through
their body (`cut`), drops API requests (`refuse`), or drops the live stream too
(`down`), or only the spend's 30 second poll (`poll`). Set `CHROME` if Google
Chrome is not in `/Applications`.

```sh
yagura evidence run --page lost-connection -- sh -c 'pnpm install --frozen-lockfile && pnpm -r build && node "${PWD%.base}/.claude/skills/verify-yagura/scripts/lost-connection.mjs"'
```

For a judge's base drive, add `--at base` before `--`. The same driver runs
from the head checkout against the base checkout's build.

Expect exit 0 and `all checks passed`, for the Talk page, the projects list,
and the project page under each of `cut`, `refuse`, and `down`:

- The header and the earlier content stay, with no uncaught page error.
- The header menu says `daemon unreachable`, and says the host again after
  recovery.
- The content changed during the loss appears without a reload.

At 1440×900 on the projects list, with no new event, the header says `daemon
unreachable` within 5 seconds under `down`, and within 40 seconds under `poll`
while every other read succeeds. It says the host again after recovery.

A first load of the projects list with requests dropped shows `Failed to
fetch`, then loads by itself once requests pass.

On a tree without the fix the drive exits 1: pages go blank on a cut reply.

This drive is Chromium. It does not test a real iPhone or WebKit.
