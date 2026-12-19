#!/bin/sh
set -eu

: "${YAGURA_EVIDENCE:?Run this through launch.sh with an evidence directory}"
: "${YAGURA_VERIFY_URL:?Run this through launch.sh}"

request() {
  expected_status=$1
  file=$2
  path=$3
  shift 3
  status=$(curl -q -fsS --noproxy '*' --max-time 5 -o "$YAGURA_EVIDENCE/$file" -w '%{http_code}' "$@" "$YAGURA_VERIFY_URL$path")
  if [ "$status" != "$expected_status" ]; then
    echo "$path returned HTTP $status, expected $expected_status" >&2
    exit 1
  fi
}

request 200 environments-before.json /api/environments
request 201 environment-created.json /api/environments -H 'Content-Type: application/json' \
  --data '{"id":"offline-demo","name":"Offline demo","provider":"local-process","capacity":1}'
request 200 environment-read.json /api/environments/offline-demo
request 200 environment-deleted.json /api/environments/offline-demo/delete -X POST
request 200 environments-after.json /api/environments

node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function body(filename) {
  return JSON.parse(readFileSync(join(process.env.YAGURA_EVIDENCE, filename), "utf8"));
}

assert.deepEqual(body("environments-before.json"), []);
for (const filename of ["environment-created.json", "environment-read.json"]) {
  const { id, name, provider, capacity } = body(filename).environment;
  assert.deepEqual({ id, name, provider, capacity }, {
    id: "offline-demo",
    name: "Offline demo",
    provider: "local-process",
    capacity: 1,
  }, filename);
}
assert.deepEqual(body("environment-deleted.json"), { deleted: true });
assert.deepEqual(body("environments-after.json"), []);
console.log("Environment lifecycle verified");
JS
