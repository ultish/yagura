# Isolated launch and environment lifecycle

Start Yagura with an empty home, then create, read back, and delete a local-process environment through the daemon API.

## Sub-features

- `health` identifies the running instance and confirms its home.
- `environment-lifecycle` saves a local-process environment and removes it after readback.

## How to get to it (user POV)

Run `yagura daemon` to serve the dashboard and API. The dashboard's **Environments** page manages environments. This check uses the public API for those operations. See the [API reference](../../../../docs/api.md#environments).

## Driving it with curl

Use the [guide's local prerequisites](../SKILL.md#prerequisites). From the checkout root, run:

```sh
yagura evidence run --page yagura -- .claude/skills/verify-yagura/scripts/launch.sh .claude/skills/verify-yagura/scripts/verify-environment.sh
```

For an unrecorded run outside a worker or judge session, export `YAGURA_EVIDENCE` as described in the [guide](../SKILL.md#evidence) and run the command after `--`.

The launch and feature checks must all exit zero. Compare the captured bodies with these results.

| Request                                      | Expected result                                                                                              | Evidence file              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `GET /api/health`                            | HTTP 200 with `ok: true` and `home` equal to the fresh `YAGURA_HOME`                                         | `health.json`              |
| `GET /api/environments`                      | HTTP 200 with `[]` before creation                                                                           | `environments-before.json` |
| `POST /api/environments`                     | HTTP 201 with environment ID `offline-demo`, name `Offline demo`, provider `local-process`, and capacity `1` | `environment-created.json` |
| `GET /api/environments/offline-demo`         | HTTP 200 with the same ID, name, provider, and capacity                                                      | `environment-read.json`    |
| `POST /api/environments/offline-demo/delete` | HTTP 200 with `{"deleted":true}`                                                                             | `environment-deleted.json` |
| `GET /api/environments`                      | HTTP 200 with `[]` after deletion                                                                            | `environments-after.json`  |

The feature script checks each status and compares the JSON values. Launch and shutdown output stays in `daemon.log` alongside the response bodies.

## Gotchas

- Use a fresh home for each drive. An existing environment changes the expected results.
- The environment record uses the local-process provider. This journey needs no project, lease, forge, or model service.
