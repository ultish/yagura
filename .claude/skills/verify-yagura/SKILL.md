---
name: verify-yagura
description: Verify Yagura dashboard behavior through its local daemon API and record the responses with yagura evidence run.
---

# Verify Yagura

## Launch and doctor

Use pnpm 11 and Node 26, the version in `.nvmrc`. Run
`pnpm install --frozen-lockfile && pnpm -r build`.
For a manual session, set `proof_port` to a free loopback port other than 7300.

```sh
proof_home=$(mktemp -d)
proof_dir=${YAGURA_EVIDENCE:-$(mktemp -d)}
env -u YAGURA_ROLE -u YAGURA_HTTPS_CERT -u YAGURA_HTTPS_KEY \
  YAGURA_HOME="$proof_home" YAGURA_SKILLS_DIR="$proof_home/skills" \
  YAGURA_BIND=127.0.0.1 YAGURA_PORT="$proof_port" \
  node apps/cli/dist/main.js daemon >"$proof_dir/manual-daemon.log" 2>&1 &
proof_pid=$!
curl -fsS --noproxy '*' --retry 10 --retry-connrefused --retry-max-time 10 --max-time 2 \
  "http://127.0.0.1:$proof_port/api/health" >"$proof_dir/manual-health.json" &&
  node -e 'require("node:assert/strict").deepEqual(JSON.parse(require("node:fs").readFileSync(process.argv[1])), { ok: true, home: process.argv[2] })' \
    "$proof_dir/manual-health.json" "$proof_home" &&
  grep -F "yagura daemon on http://127.0.0.1:$proof_port, home $proof_home" "$proof_dir/manual-daemon.log"
```

The health response must equal `{"ok":true,"home":"<proof_home>"}` with the
temporary home's actual path. The last command prints the matching startup
line. If any check fails, read the log and clean up before retrying.

## Drive and capture evidence

Use the recorded command in the [feature map](features/README.md).
The project report and home strip drivers choose a free port and starts its own daemon.
It uses `curl -f` to check the dashboard's project, conversation, and bell
responses. It checks gate state through `/api/gates`.
The recorder provides `$YAGURA_EVIDENCE` during the run and saves the files
with the run. On the agent's page, select the run in **Recorded runs** to read
its output, JSON snapshots, and daemon logs.

## Cleanup

The project report driver stops its daemon and removes its temporary home.
After a manual session, run `kill -TERM "$proof_pid"` if the daemon is still
running, then `wait "$proof_pid"` and `rm -rf "$proof_home"`. Keep the files
in `"$proof_dir"`.
