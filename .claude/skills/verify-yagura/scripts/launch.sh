#!/bin/sh
set -eu

: "${YAGURA_EVIDENCE:?Set YAGURA_EVIDENCE to an existing directory outside the checkout}"
checkout=$(pwd -P)
YAGURA_EVIDENCE=$(cd "$YAGURA_EVIDENCE" && pwd -P)
case "$YAGURA_EVIDENCE/" in
  "$checkout/"*) echo "YAGURA_EVIDENCE must be outside the checkout" >&2; exit 1 ;;
esac
export YAGURA_EVIDENCE

pnpm install --offline --frozen-lockfile
pnpm -r build

YAGURA_HOME=$(mktemp -d "${TMPDIR:-/tmp}/yagura-verify.XXXXXX")
daemon_pid=
cleanup() {
  if [ -n "$daemon_pid" ]; then
    kill "$daemon_pid" 2>/dev/null || :
    wait "$daemon_pid" || :
  fi
  rm -rf -- "$YAGURA_HOME"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

YAGURA_PORT=$(node --input-type=module <<'JS'
import { createServer } from "node:net";

const probe = createServer();
probe.listen(0, "127.0.0.1", () => {
  console.log(probe.address().port);
  probe.close();
});
JS
)
if [ "$YAGURA_PORT" = 7300 ]; then
  echo "Port 7300 is reserved for the developer daemon" >&2
  exit 1
fi
export YAGURA_HOME YAGURA_PORT
export YAGURA_BIND=127.0.0.1 YAGURA_AUTH=off
export YAGURA_VERIFY_URL="http://$YAGURA_BIND:$YAGURA_PORT"
unset YAGURA_TOKEN_FILE YAGURA_HTTPS_CERT YAGURA_HTTPS_KEY YAGURA_SKILLS_DIR
unset YAGURA_CLI YAGURA_ATTEMPT YAGURA_ROLE YAGURA_PROJECT YAGURA_UNIT YAGURA_EVIDENCE_TOKEN YAGURA_DOCTOR_RUN YAGURA_DOCTOR_TOKEN

node apps/cli/dist/main.js daemon > "$YAGURA_EVIDENCE/daemon.log" 2>&1 &
daemon_pid=$!

for attempt in $(seq 1 30); do
  if ! kill -0 "$daemon_pid" 2>/dev/null; then
    break
  fi
  status=$(curl -q -fs --noproxy '*' --max-time 1 -o "$YAGURA_EVIDENCE/health.json" -w '%{http_code}' "$YAGURA_VERIFY_URL/api/health") || status=
  if [ "$status" = 200 ]; then
    break
  fi
  sleep 1
done
if [ "${status:-}" != 200 ]; then
  cat "$YAGURA_EVIDENCE/daemon.log" >&2
  echo "The isolated daemon did not return HTTP 200 from /api/health" >&2
  exit 1
fi

node --input-type=module - "$YAGURA_EVIDENCE/health.json" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const health = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert.deepEqual(health, { ok: true, home: process.env.YAGURA_HOME });
console.log(JSON.stringify(health));
JS
printf 'Yagura is ready at %s\n' "$YAGURA_VERIFY_URL"

if [ "$#" -gt 0 ]; then
  "$@"
fi
