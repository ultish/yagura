---
name: verify-yagura
description: Launch Yagura in a disposable local home and verify daemon API behavior offline. Use for worker and judge evidence runs against a checkout.
---

# Verify Yagura locally

## Prerequisites

Run from the checkout root. Have Node.js 22.16 or newer with SQLite support (the repo uses Node 26), pnpm 11.25.0, Git, curl, and standard shell utilities available locally. Use a pnpm store already populated for this checkout's `pnpm-lock.yaml` and your platform, including the esbuild binary. Before going offline, prime the store with `pnpm install --frozen-lockfile` on a connected machine and carry the store with you. Point pnpm at that store if it lives outside the usual location.

The launcher installs with `pnpm install --offline --frozen-lockfile` and builds with `pnpm -r build`. The daemon and CLI load the built core package, and the daemon serves the built dashboard on the same port.

## Launch

Set up [evidence capture](#evidence) first. Then run:

```sh
.claude/skills/verify-yagura/scripts/launch.sh sh
```

The launcher starts the checkout's built CLI in `daemon` mode. It gives the daemon a new temporary `YAGURA_HOME` and picks a free port on `127.0.0.1` other than 7300. Auth is off for this loopback instance. The launcher checks health before it opens the child shell. Open the printed URL for the dashboard, or use `$YAGURA_VERIFY_URL` in the child shell for API requests. If a parallel process claims the selected port before Yagura binds, rerun the launcher to pick another port.

## Doctor

From the child shell, run the read-only health check:

```sh
curl -q -fsS --noproxy '*' --max-time 5 "$YAGURA_VERIFY_URL/api/health"
```

Expect HTTP 200 and JSON with `ok: true` and `home` exactly equal to the child shell's `$YAGURA_HOME`. The launcher compares both fields before it runs any feature command. If startup fails, inspect `$YAGURA_EVIDENCE/daemon.log`.

## Drive

Use the [feature index](features/README.md) for the command, expected response, and evidence files. Pass the feature script to the launcher in place of `sh` for an unattended run.

## Evidence

In a worker or judge session, use the page's `yagura evidence run --page …` command from the original session and cite the resulting run ID. The recorder sets `YAGURA_EVIDENCE` for the child command. Check the recorded command's exit code as well as the saved bodies.

For a standalone drive, create a fresh evidence directory outside the checkout before launch:

```sh
export YAGURA_EVIDENCE="$(mktemp -d "${TMPDIR:-/tmp}/yagura-evidence.XXXXXX")"
printf '%s\n' "$YAGURA_EVIDENCE"
```

Keep the daemon output and HTTP bodies there. Use a fresh directory for each drive so the files describe one launch.

## Cleanup

Exit the child shell when finished. The launcher stops and waits for its daemon and removes its temporary home when the child command finishes or the launcher receives an interrupt or termination signal. The evidence directory remains available after shutdown. For a recorded run, retrieve the files from the run's artifacts.
