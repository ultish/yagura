---
name: verify-yagura
description: Verify Yagura dashboard behavior through its local daemon API and record the responses with yagura evidence run.
---

# Verify Yagura

## Launch and doctor

Use pnpm 11 and Node 22.16 or newer. Run `pnpm install --frozen-lockfile` and
`pnpm -r build`. For a manual session, run the built CLI with a fresh
`YAGURA_HOME` and a free loopback port other than 7300.

```sh
proof_home=$(mktemp -d)
env -u YAGURA_ROLE YAGURA_HOME="$proof_home" YAGURA_BIND=127.0.0.1 YAGURA_PORT="$proof_port" node apps/cli/dist/main.js daemon &
proof_pid=$!
curl -fsS "http://127.0.0.1:$proof_port/api/health"
```

Set `proof_port` to the free port before running the commands. The health
response must contain `{"ok":true,"home":"<proof_home>"}` with the temporary
home's actual path. Confirm that the daemon log names the same home and port.

## Drive and capture evidence

Use the recorded command in the [feature map](features/README.md).
The project report driver chooses a free port and starts its own daemon.
It uses `curl -f` and compares JSON values from the same endpoints as the
dashboard. Read the output and the JSON snapshots under `$YAGURA_EVIDENCE`.

## Cleanup

The project report driver stops its daemon and removes its temporary home.
After a manual session, run `kill -TERM "$proof_pid"`, wait for that process,
and remove `"$proof_home"`. Keep the recorded evidence.
