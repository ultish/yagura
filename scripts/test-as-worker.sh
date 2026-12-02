#!/bin/sh
# Runs `pnpm -r test` (or the command given) in a shell that carries every variable a worker session and its evidence runs set,
# so the suite is proven the same inside an agent session as outside it: scripts/test-as-worker.sh [command...]
set -eu
tmp="$(mktemp -d)"
mkdir -p "$tmp/home" "$tmp/bin" "$tmp/evidence"
export YAGURA_HOME="$tmp/home"
export YAGURA_CLI="$tmp/bin/yagura"
export YAGURA_ATTEMPT=42
export YAGURA_EVIDENCE_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef
export YAGURA_PROJECT=demo
export YAGURA_UNIT=U1
export YAGURA_ROLE=worker
export YAGURA_PUSH_BRANCH=yagura/demo/u1
export YAGURA_VERSION_TESTBED=1.2.0-yg-demo-u1-abc1234
export YAGURA_EVIDENCE="$tmp/evidence"
export YAGURA_AT=2026-12-02T00:00:00.000Z
export YAGURA_SHA=0123456789abcdef0123456789abcdef01234567
if [ "$#" -eq 0 ]; then set -- pnpm -r test; fi
exec "$@"
