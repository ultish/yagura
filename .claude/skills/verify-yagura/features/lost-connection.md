# Lost connection

A background refresh that fails outright or is cut off partway through a reply
leaves the page showing what it had, with the header menu saying `daemon
unreachable`, and the page catches up by itself once the daemon is reachable.
A page whose live stream dropped catches up when the stream reconnects.

From a clean commit, drive the built dashboard in headless Chrome at iPhone
size (390×844, touch). The driver starts its own daemon on a temporary home and
a free port, with a proxy in front of it that ends API replies halfway through
their body (`cut`), drops API requests (`refuse`), or drops the live stream too
(`down`). Set `CHROME` if Google Chrome is not in `/Applications`.

```sh
yagura evidence run --page lost-connection -- sh -c 'pnpm install --frozen-lockfile && pnpm -r build && node .claude/skills/verify-yagura/scripts/lost-connection.mjs'
```

Expect exit 0 and `all checks passed`, for the Talk page, the projects list,
and the project page under each of `cut`, `refuse`, and `down`:

- The header and the earlier content stay, with no uncaught page error.
- Under `cut` and `refuse` the header menu says `daemon unreachable`, and says
  the host again after recovery. A dropped stream alone starts no read, so
  `down` expects no header change.
- The content changed during the loss appears without a reload.

A first load of the projects list with requests dropped shows `Failed to
fetch`, then loads by itself once requests pass.

On a tree without the fix the drive exits 1: pages go blank on a cut reply.

This drive is Chromium. It does not test a real iPhone or WebKit.
