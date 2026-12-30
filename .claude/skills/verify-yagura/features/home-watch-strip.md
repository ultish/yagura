# Home page project strip

Scrolling the home page past the towers pins a compact project strip under
the nav. The strip takes no space in the layout, so showing or hiding it
moves nothing else, and it shows only once the towers have scrolled off the
top of the view under the nav.

From a clean commit, drive the built dashboard in headless Chrome, with
`overflow-anchor: none` as on iOS. The driver starts its own daemon on a
temporary home and a free port, with the harness held so no agent starts.
Sixteen closed projects, listed open, make the page tall enough to scroll the
towers off the top.
Set `CHROME` if Google Chrome is not in `/Applications`.

```sh
yagura evidence run --page home-watch-strip -- sh -c 'pnpm install --frozen-lockfile && pnpm -r build && node "${PWD%.base}/.claude/skills/verify-yagura/scripts/home-watch-strip.mjs"'
```

For a judge's base drive, add `--at base` before `--`. The same driver runs
from the head checkout against the base checkout's build.

Expect exit 0 and `all checks passed`:

- At 390×844, with an empty bell and again with eight bell items, scrolling
  4px at a time past the towers and back shifts nothing (0 shifts), and the
  strip appears once on the way down and disappears once on the way up.
- With eight bell items the towers start below the first screen. At scroll
  position 0 there is no strip and the bell heading is fully visible. A jump
  to the bottom shows the strip under the nav; a jump back hides it.
- At 1280×800 the scrolled strip sits under the nav and clicking its link
  opens `/p/beta`.

On a tree without the fix the drive exits 1: 44px shifts in the slow scrolls
and a strip at scroll position 0 with a long bell.

This drive is Chromium. It does not test a real iPhone or WebKit.
