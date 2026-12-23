# HTTP API

The daemon serves a JSON API. The dashboard uses it, and your scripts can too.

The same routes are described for tools in [a WADL file](api.wadl). A test keeps both files in step with the daemon's routes.

**The API is unversioned and carries no stability promise.** Routes, inputs and response shapes can change or disappear in any commit, with no deprecation period. If a script depends on the API, check it again after you update yagura.

## Base address

By default the daemon listens on `http://127.0.0.1:7300`. All API routes start with `/api/`.

| Setting | Environment variable                    | `yagura.yaml`             | Default     |
| ------- | --------------------------------------- | ------------------------- | ----------- |
| Address | `YAGURA_BIND`                           | `bind`                    | `127.0.0.1` |
| Port    | `YAGURA_PORT`                           | `port`                    | `7300`      |
| HTTPS   | `YAGURA_HTTPS_CERT`, `YAGURA_HTTPS_KEY` | `https_cert`, `https_key` | plain HTTP  |

With a certificate and key set, the port answers HTTPS only.

## Documentation addresses

A running daemon serves its own documentation. These addresses never need a token, and work whether or not the dashboard is built.

| Address          | Content                                                       |
| ---------------- | ------------------------------------------------------------- |
| `/llms.txt`      | A short plain-text index: what yagura is, and these addresses |
| `/docs/api`      | This reference as a web page                                  |
| `/docs/api.md`   | This reference as Markdown                                    |
| `/docs/api.wadl` | The routes as WADL                                            |

## Authentication

Whether you need a token depends on the address the daemon listens on.

| Daemon listens on                                          | Token                           |
| ---------------------------------------------------------- | ------------------------------- |
| `127.0.0.1`, `localhost` or `::1`                          | Not required                    |
| Any other address                                          | Required on every `/api/` route |
| Any other address, with `YAGURA_AUTH=off` (or `auth: off`) | Not required                    |

The token is in `$YAGURA_HOME/token` (`~/.yagura/token` by default). `YAGURA_TOKEN_FILE` or `token_file` moves it. There is one token and no user accounts, and it grants full control.

Send it in a header:

```sh
curl -H "Authorization: Bearer $(cat ~/.yagura/token)" http://yagura.example.com:7300/api/health
```

Or as the `token` query parameter, for clients that cannot set headers, such as a browser `EventSource`:

```
/api/stream?token=<token>
```

When both are sent, a `Bearer` header wins over the query parameter. A missing or wrong token gives `401` with `{"error":"unauthorized"}`.

## Requests and responses

- Send request bodies as JSON. The daemon does not check the `Content-Type` header.
- Where an entry below shows a body, fields marked `?` are optional. Where every field is optional, you can leave the body out, except on the routes in the next point.
- On six routes the body cannot be left out, even though every field is marked `?`. `POST /api/environments/:id`, `POST /api/projects/:id/options` and `POST /api/repos/:id/options` need at least `{}`. `POST /api/threads` and `POST /api/threads/:id/messages` need a `message`, `images`, or both. `POST /api/actions/:id/run` needs a `repoId` when the action applies to every repo.
- Path parameters: `:id` of a project, repo or environment is its slug. `:seq` is a unit's number inside its project (`3` for U3). Every other `:id` is a number.
- Times are ISO 8601 strings, costs are US dollars, and commit ids are full hexadecimal strings.

## Errors

An error response is JSON with an `error` string:

```json
{ "error": "project nope not found" }
```

| Status | Meaning                                                                                                          |
| ------ | ---------------------------------------------------------------------------------------------------------------- |
| `400`  | The input is wrong. Also the status for any failure that has no other status, including a body that is not JSON. |
| `401`  | The token is missing or wrong.                                                                                   |
| `404`  | The thing named does not exist: any unhandled error whose message contains `not found`.                          |
| `409`  | The current state does not allow the change, for example retrying a unit that is not stuck.                      |

Some routes catch their own errors and answer `400` or `409` even when the message says `not found`. Two routes add fields next to `error`: `POST /api/repos` can add `needsRoute: true`, and `POST /api/repos/:id/options` can add `plan`. A path that is not a route answers `404`, with a plain text body unless it is a `GET` to a daemon that serves the dashboard.

## Examples

Both examples run against a fresh daemon. If yours requires a token, add `-H "Authorization: Bearer $TOKEN"`.

```sh
BASE="${BASE:-http://127.0.0.1:7300}"
```

Read the daemon's health and its projects:

```sh
curl -sS "$BASE/api/health"
curl -sS "$BASE/api/projects"
```

The first prints `{"ok":true,"home":"/home/you/.yagura"}`. The second prints `[]` until you create a project.

Change a setting, read it back, then remove the override. This changes the daemon you point it at, and the last command also removes an override you already had for this setting:

```sh
curl -sS -X POST "$BASE/api/settings" -d '{"scope":"global","key":"max_parallel_agents","value":2}'
curl -sS "$BASE/api/settings/overview" | grep -o '"max_parallel_agents":{[^}]*}'
curl -sS -X POST "$BASE/api/settings/clear" -d '{"scope":"global","key":"max_parallel_agents"}'
```

The three commands print `{"ok":true}`, then `"max_parallel_agents":{"running":0,"limit":2}`, then `{"cleared":true}`.

## Walkthrough: drive yagura from a request to merged work

You send a request in plain words. The watchman, yagura's conversational agent, answers with a proposal. You apply it, and yagura's agents plan, build, check and merge the work. **Every agent run spends money.**

The commands run in order against a fresh daemon whose agent harness (by default the `claude` command) is installed and signed in. Each answer is JSON. Where a command uses a variable such as `$THREAD`, set it from an earlier answer as the step says. What the watchman proposes depends on your request, so your project ids, unit numbers and gate options will differ. If your daemon requires a token, add `-H "Authorization: Bearer $TOKEN"` to each command.

### 1. Check the daemon

```sh
BASE="${BASE:-http://127.0.0.1:7300}"
curl -sS "$BASE/api/health"
```

### 2. Register existing code (optional)

Skip this to have the watchman propose a new repo. For existing code, set `SOURCE` to a git URL, or to the path of a bare repo on the daemon's machine, then name the repo in your request. See [`POST /api/repos`](#post-apirepos) for URLs that need `forge` or `land`.

```sh
curl -sS -X POST "$BASE/api/repos" -d "{\"source\":\"$SOURCE\"}"
```

### 3. Send a request

```sh
curl -sS -X POST "$BASE/api/threads" -d '{"message":"Build a small command-line tool that prints the current time in UTC."}'
```

Set `THREAD` to `thread.id` from the answer.

### 4. Wait for the reply

```sh
curl -sS "$BASE/api/threads/$THREAD"
```

Repeat every few seconds until `busy` is `false` and the last entry of `messages` has a `role` other than `human`. A `watchman` message is the reply. A `system` message says what went wrong.

### 5. Answer the watchman

If the reply asks something, or you want the proposal changed, send another message and then wait as in step 4.

```sh
curl -sS -X POST "$BASE/api/threads/$THREAD/messages" -d '{"message":"Keep it as small as you can."}'
```

### 6. Apply or discard the proposal

Read `proposals` in the thread. Each has a `state` and a `body` that lists what would be created. Set `PROPOSAL` to the `id` of one whose `state` is `pending`. A reply does not always carry a proposal; if there is none, answer the watchman (step 5). Then run one of these two commands.

Apply it. The answer's `result.projects` lists the new project ids:

```sh
curl -sS -X POST "$BASE/api/proposals/$PROPOSAL/apply"
```

Or discard it, and send a new request or message:

```sh
curl -sS -X POST "$BASE/api/proposals/$PROPOSAL/discard" -d '{"reason":"Not what I meant."}'
```

### 7. Follow projects and units

List the projects, and set `PROJECT` to a `project.id`:

```sh
curl -sS "$BASE/api/projects"
```

Read one project. `units` lists its units of work; it fills in once a planning round has run. Set `SEQ` to the `seq` of a unit whose `type` is `work`:

```sh
curl -sS "$BASE/api/projects/$PROJECT"
```

A unit's `state` goes `waiting`, `building`, `judging`, `ready`, then `merged`. It can also become `stuck` or `dropped`. A project is finished when `project.state` is `closed`. Read one unit's account of itself:

```sh
curl -sS "$BASE/api/projects/$PROJECT/units/$SEQ/story"
```

Read what happened since event id `SINCE`. Pass the largest `id` you have seen to get only newer events:

```sh
curl -sS "$BASE/api/projects/$PROJECT/events?since=${SINCE:-0}"
```

Or keep a connection open and receive events as they happen. This command stops after 5 seconds; leave out `--max-time` and the `||` part to follow for good:

```sh
curl -sSN --max-time 5 "$BASE/api/stream?project=$PROJECT" || [ $? -eq 28 ]
```

### 8. Answer gates

A gate is a question that waits for you, such as whether to merge a unit. Work behind it does not move until you answer. Check for open gates as you follow progress:

```sh
curl -sS "$BASE/api/gates?state=open"
```

Set `GATE` to a gate's `id` and `ANSWER` to one of its `options`. A gate with no `options` takes any text.

```sh
curl -sS -X POST "$BASE/api/gates/$GATE/answer" -d "{\"answer\":\"$ANSWER\"}"
```

Or clear a gate without answering it:

```sh
curl -sS -X POST "$BASE/api/gates/$GATE/dismiss"
```

## Streaming endpoints

Three routes answer with [server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) (`text/event-stream`) instead of JSON. Use `curl -N` to see events as they arrive. The daemon checks for new data every 500 ms. For an unknown attempt or doctor run id, the stream answers `200` and closes without events.

```sh
curl -N "$BASE/api/stream?since=latest"
```

### `GET /api/stream`

Purpose: follow everything that happens, as it happens.

- Query: `since?` is the last event id you have seen (only newer events are sent), or `latest` to skip the history. `project?` limits events to one project.
- Header: `Last-Event-ID` works like `since`. `since` wins when both are sent.
- Events: `event: yagura`, `id:` the event id, `data:` an [Event](#event).
- The stream never ends by itself.

A browser `EventSource` reconnects to the same URL. With `since` in the URL, that URL's value is used again, not `Last-Event-ID`.

### `GET /api/attempts/:id/stream`

Purpose: follow one agent's log.

- Query: `from?` is the first log line to send, counting from 0 (default 0).
- Events: `event: line`, `id:` the line number, `data:` a [LogLine](#logline). When the attempt is neither queued nor running and no lines remain, one `event: end` with `data: {"state": AttemptState}`, and the stream closes.
- To resume, pass `from` as the last line number plus one. `Last-Event-ID` is not read.

### `GET /api/doctor-runs/:id/stream`

Purpose: follow one doctor run's log. Same query and events as the attempt stream. `end` carries `{"state": "done" | "failed" | "stopped"}`.

## Projects

### `GET /api/projects`

Purpose: list all projects.

- Response: [ProjectSummary](#projectsummary)`[]`.

### `POST /api/projects`

Purpose: create a project.

- Body: `{ goal, repos, environment, id?, name?, predicate?, standing?, merge?, references?, issues? }`. `repos` and `references` are repo ids, `environment` an environment id, `merge` is `"auto"` or `"human"` (default `"human"`), `issues` is a list of strings. `id` is derived from `name` or `goal` when absent. A project with no `predicate` is standing unless you say otherwise, and `standing: false` needs a `predicate`.
- Response: `201` [ProjectSummary](#projectsummary). `409` when the id is taken.

### `GET /api/projects/:id`

Purpose: everything the project page shows.

- Response: [ProjectSummary](#projectsummary) plus
  - `repos`: [Repo](#repo) with `target: string | null`
  - `units`: [UnitView](#unitview)`[]`
  - `threads`: thread ids, and `originThreadId: number | null`
  - `deps`: `{ unitId, dependsOn }[]` (unit database ids)
  - `elsewhere`: `{ unitId, name, state }[]`, dependencies on other projects
  - `gates`: [Gate](#gate)`[]`
  - `waiting`: `{ unitId, reason }[]`
  - `queue`: unit database ids of the units waiting only for an agent slot, in the order the engine hands slots out: ready units, and building or judging units with no agent running. Empty while the project is stopped, paused or closed
  - `runOrder`: unit database ids in the order they are expected to get an agent slot if every agent now at work succeeds: `queue`, then each waiting unit once those it comes after have merged. Leaves out units that are paused, stuck, waiting for an answer from the developer or for another project, and units behind one of those. Empty while the project is stopped, paused or closed
  - `slotsFull`: `true` when the project or yagura is at its cap of running agents
  - `skills`: `{ skill, purposes, repos, installed }[]`

### `GET /api/projects/:id/graph`

Purpose: the dependency graph of the project's work units.

- Response: `{ nodes: { seq, title, state, repoId, group }[], edges: { from, to }[], groups: { key, kind: "proposal" | "round", label, detail, threadId, decisions: { id, text }[] }[] }`. An edge means `from` comes after `to`; both are unit numbers.

### `GET /api/projects/:id/events`

Purpose: page through the project's history.

- Query: `since?` returns events with a larger id (default 0).
- Response: [Event](#event)`[]`, oldest first, at most 500. An unknown project gives `[]`.

### `POST /api/projects/:id/andon`

Purpose: stop all work on a project, or clear the stop.

- Body: `{ reason: string | null }`. `null` clears it.
- Response: [Project](#project).

### `POST /api/projects/:id/options`

Purpose: change a project's own choices.

- Body: `{ name?, merge?, environmentId?, standing?, refs?, targets? }`. `name` is the project's display name, 1 to 100 characters after trimming; its id, URLs and `@mentions` do not change. `merge` is `"auto"` or `"human"`, `refs` is a list of strings, `targets` maps a repo id to the branch its work lands on (`null` for the default branch).
- Response: `{ project: Project }`.

### `POST /api/projects/:id/state`

Purpose: close or reopen a project.

- Body: `{ state: "open" | "closed" }`.
- Response: `{ project: Project }`.

### `GET /api/projects/:id/spec`

Purpose: read the project's spec document.

- Response: `{ text, updatedBy: string | null, updatedAt: string | null }`. Empty text and nulls when there is none.

### `PUT /api/projects/:id/spec`

Purpose: replace the spec document.

- Body: `{ text, since? }`. `since` is the `updatedAt` you read (or `null` if there was none). If the spec changed after that, the answer is `409`. Without `since`, the text is overwritten.
- Response: `{ text, updatedBy, updatedAt }`.

### `GET /api/projects/:id/prompt-reviews`

Purpose: list the project's last 5 prompt reviews, newest first.

- Response: `{ id, projectId, state: "queued" | "running" | "done" | "failed" | "stopped", units: number[], summary, error, findings: { cause, units, text }[], suggestions: PromptSuggestion[], startedAt, endedAt }[]`, where PromptSuggestion is `{ id, role, kind: "guidance" | "notes", cause, text, why, units, state: "open" | "accepted" | "rejected", before, after, replacesDefault, stale }`.

### `POST /api/projects/:id/prompt-reviews`

Purpose: ask for a prompt review.

- Response: `202` `{ id }`. `409` when one is already under way.

### `POST /api/prompt-reviews/:id/stop`

Purpose: stop a prompt review.

- Response: `{ stopped: true }`, or `409`.

### `POST /api/prompt-suggestions/:id/:decision`

Purpose: accept or reject a suggestion. `:decision` is `accept` or `reject`.

- Body (accept only): `{ text?, before? }`. `text` replaces the suggested text.
- Response: `{ decided: true }`.

## Units

### `GET /api/projects/:id/units/:seq`

Purpose: a unit with its project and attempts.

- Response: `{ project: Project, unit: Unit, attempts: Attempt[], handoffPaths: string[] }` ([Project](#project), [Unit](#unit), [Attempt](#attempt)). The paths are files on the daemon's machine.

### `GET /api/projects/:id/units/:seq/story`

Purpose: what happened to a unit and why, as the unit page shows it.

- Response:
  - `unit` ([Unit](#unit)), `projectId`, `base`, `checkout`, `costUsd`, `started`, `ended`, `takesNotes`
  - `pr`: `{ number, url, repo, forge, draft, blocker } | null`
  - `autoMerge`: `{ since, waiting } | null`
  - `moves`: `{ id, at, from, to }[]` (state changes)
  - `rounds`: `{ n, at, text }[]`
  - `entries`: `{ id, at, actor, who, attempt, status, body, lines, folded, detail?, state, round }[]`, the timeline. `actor` is `planner`, `worker`, `judge`, `lead`, `person` or `yagura`; `lines` is `{ ref, kind, text, checks: { ok, text }[], disagreements }[]`
  - `agents`: `{ attemptId, role, unitSeq, n, agentNo, model, startedAt, endedAt, costUsd, contextPeak, outcome, tone, counted, shared, note }[]`
  - `now`: `{ headline, detail: string[] }`, and `running`: `{ attemptId, agentNo, role, startedAt } | null`
  - `gates`: [Gate](#gate)`[]`
  - `dependencies`: `{ direction: "needs" | "feeds", other: { id, projectId, name, seq, repoId, title, state }, state: { text, tone } }[]`
  - `origin`: `{ threadId, title } | null`
  - `proof`: `{ page, isNew, lines, status: "pending" | "missing" | "failed" | "held", failsOnBase, runs }[]`
  - `notes`: `{ id, unitId, body, createdAt, delivery: { kind, text } }[] | null`

### `GET /api/projects/:id/units/:seq/code`

Purpose: the unit's change, from the merge commit or else from its last handed-off branch.

- Response: `{ code: null }` when there is nothing yet, or `{ code }` where `code` is a [Change](#change) with `source: "merged" | "branch"` and `branch: string | null` added.

### `GET /api/projects/:id/units/:seq/shots`

Purpose: the unit's screenshots, compared with how each screen looked before it, the clearest changes first.

- Response: `{ shots: Shot[], comparing: number }` ([Shot](#shot)). `comparing` is how many are still being compared; ask again until it is 0.

### `GET /api/projects/:id/units/:seq/disagreements`

Purpose: what you can do when you disagree with something an agent said about this unit.

- Response: `{ choices: ("follow-up" | "fix" | "note")[], fix: string | null }`. `fix` says what a fix would do.

### `POST /api/projects/:id/units/:seq/disagreements`

Purpose: record a disagreement.

- Body: `{ action, ref, about, reason }`. `action` is one of the `choices` above. `ref` and `about` name what you disagree with (the `ref` and `text` of a story line). All are required.
- Response: `201` `{ id, projectId, unitId, ref, about, reason, action, state: "open" | "planned" | "noted", followUpUnitId, createdAt, delivery: string | null }`.

### `POST /api/projects/:id/units/:seq/retry`

Purpose: retry a stuck unit.

- Body: `{ note? }`.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/note`

Purpose: tell the unit's agents something.

- Body: `{ note }`, not empty.
- Response: `{ note: { id, unitId, body, createdAt, delivery: { kind, text } }, unit: UnitView }`.

### `POST /api/projects/:id/units/:seq/tell`

Purpose: write to the unit's lead, which decides what the worker and judge are told. It wakes the lead at once in any unfinished state, also while a worker or judge runs; a lead that drops, narrows or redirects the unit stops the running attempt as part of applying its decision. Leads count only toward `max_parallel_agents`, never toward environment slots or the project cap.

- Body: `{ note, narrow? }`, `note` not empty. With `narrow: true` the lead is asked to propose a smaller acceptance, which you approve before anything changes.
- Response: `{ note: { id, unitId, body, createdAt, delivery: { kind, text } }, unit: UnitView }`.

### `POST /api/projects/:id/units/:seq/wake`

Purpose: ask the unit lead to look at a unit now, also while its worker or judge runs. Refused with 409 only for a merged or dropped unit, or while a lead is already deciding.

- Body: `{ note? }`.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/cancel`

Purpose: drop an unfinished unit for good.

- Body: `{ reason? }`.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/hold`

Purpose: stop agents from starting on a unit until it is released.

- Body: `{ note? }`.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/release`

Purpose: release a held unit.

- Body: `{ note? }`.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/run-next`

Purpose: mark an unfinished unit to get its project's next free agent slot ahead of the other units, or take the mark off again. The latest marked unit goes first; the unfinished units it comes after go ahead with it; a held unit is skipped. Running agents are not stopped.

- Body: `{ enabled? }`. Anything other than `false` marks the unit; `false` removes the mark and returns the unit to its creation-order place.
- Response: [UnitView](#unitview). `runNext` is a number while the unit is marked and `null` otherwise.
- Errors: 409 when the unit is already marked (or not marked, for `false`), is merged or dropped, or is a planning round.

### `POST /api/projects/:id/units/:seq/auto-merge`

Purpose: turn auto-merge on or off for one unit.

- Body: `{ enabled: boolean }`. Anything other than `true` turns it off.
- Response: [UnitView](#unitview).

### `POST /api/projects/:id/units/:seq/title`

Purpose: rename a unit.

- Body: `{ title }`, 1 to 100 characters.
- Response: [Unit](#unit).

### `POST /api/projects/:id/units/:seq/tag`

Purpose: set the tag yagura pushes when the unit merges, or remove it.

- Body: `{ tag: string | null }`.
- Response: [Unit](#unit).

### `GET /api/trace/:target`

Purpose: find the units behind a commit or an issue reference. `:target` is a commit id (7 to 40 hex characters) or a reference such as `gitlab#7`, URL-encoded.

- Response: `{ projects: Project[], units: Trace[] }`. A Trace is the response of `GET /api/projects/:id/units/:seq`. `projects` is filled only for reference matches.

## Agents (attempts)

An attempt is one agent session on a unit.

### `GET /api/agents`

Purpose: running agents and recent ones.

- Query: `recent?` is how many recent attempts to include besides the running ones (default 50).
- Response: `{ attempts, watchman, caps: { maxParallelAgents, running } }`. `attempts` are [Attempt](#attempt) plus `unit: { id, seq, type, title, goal, projectId, state }`. `watchman` is the last 20 watchman turns (and any running): `{ id, threadId, threadTitle, messageId, pid, state, model, contextPeak, costUsd, sessionId, logPath, startedAt, endedAt }[]`.

### `GET /api/attempts/:id`

Purpose: one attempt in detail.

- Response: `{ attempt: Attempt, unit: UnitView, project: { id, state }, timeboxSeconds, contextWindow, brief, handoff, leftovers, runs, waiting, kept, recordedFrom }`. `brief`, `handoff` and `leftovers` are text or `null`. `runs` is [EvidenceRun](#evidencerun)`[]`, `waiting` is a string or `null`, `kept` is [KeptSlot](#keptslot)`[]`, and `recordedFrom` is `{ id, agentNo, unitSeq } | null`.

### `GET /api/attempts/:id/log`

Purpose: read an agent's log without streaming.

- Query: `from?`, the first line, counting from 0.
- Response: `{ lines: LogLine[], next }` ([LogLine](#logline)). Pass `next` as `from` to read on.

### `GET /api/attempts/:id/diff`

Purpose: the attempt's diff as one patch.

- Response: `{ base, head, text: string | null, truncated }`. `text` is cut at 2 MB.

### `GET /api/attempts/:id/diff-files`

Purpose: both sides of every file the attempt changed.

- Response: [DiffFiles](#difffiles).

### `GET /api/attempts/:id/steers`

Purpose: list messages sent to the agent while it ran.

- Response: [Steer](#steer)`[]`.

### `POST /api/attempts/:id/steer`

Purpose: send a message to a running agent.

- Body: `{ message }`, not empty.
- Response: [Steer](#steer). `400` if the harness cannot take messages, `409` if the agent is not running.

### `POST /api/attempts/:id/stop`

Purpose: stop a running agent.

- Body: `{ note? }`.
- Response: `{ stopped: true }`, or `409`.

### `GET /api/evidence/usage`

Purpose: how much space saved evidence takes, and how much a clean-up would free.

- Response: `{ bytes, finished: { bytes, files, units } }`. `finished` covers the files of merged and dropped units.

### `POST /api/evidence/clean-up`

Purpose: delete the files saved by the runs of merged and dropped units, screenshots included. Runs, their results and their printed output stay. This cannot be undone.

- Response: `{ files, bytes }`, what was deleted and freed.

### `GET /api/evidence/:id`

Purpose: one recorded run and its files.

- Response: `{ run: EvidenceRun, artifacts: { id, kind, name, bytes, contentType }[] }` ([EvidenceRun](#evidencerun)).

### `GET /api/artifacts/:id`

Purpose: download a file a run recorded, such as its output.

- Query: `download?`, any non-empty value, asks for `Content-Disposition: attachment`.
- Response: the file's bytes, not JSON, with its own `Content-Type`.

## Gates and inbox

### `GET /api/bell`

Purpose: what is waiting for you.

- Response: [BellItem](#bellitem)`[]`.

### `GET /api/inbox`

Purpose: what is waiting, and what was recently resolved.

- Response: `{ waiting: BellItem[], resolved }`. `resolved` is [Gate](#gate)`[]`, each with `unit: { seq, title } | null`.

### `GET /api/gates`

Purpose: list gates (questions for you).

- Query: `state?` is `open`, `answered`, `defaulted` or `cancelled`. Without it, all gates.
- Response: [Gate](#gate)`[]`.

### `POST /api/gates/:id/answer`

Purpose: answer an open gate.

- Body: `{ answer }`. When the gate has `options`, it must be one of them.
- Response: [Gate](#gate).

### `POST /api/gates/:id/dismiss`

Purpose: clear an open gate without answering.

- Response: [Gate](#gate).

## Talk (threads, watchman, proposals)

Sending a message starts a watchman agent, which spends money.

### `GET /api/threads`

Purpose: list conversations, most recently updated first.

- Response: [Thread](#thread)`[]`, each with `busy: boolean`.

### `POST /api/threads`

Purpose: start a conversation with a first message.

- Body: `{ message?, images?, autonomy? }`. Give a `message`, `images`, or both. `images` is at most 4 of `{ type: "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: <base64> }`, 5 MB each. `autonomy` is `"propose"` (default) or `"go"`.
- Response: `202` [ThreadView](#threadview). The reply arrives later.

### `GET /api/threads/search`

Purpose: search conversation messages.

- Query: `q`, the words to find; `thread?` limits it to one conversation.
- Response: `{ id, threadId, role, body, turnLog, createdAt, snippet }[]`. Empty `q` gives `[]`.

### `GET /api/threads/:id`

Purpose: one conversation.

- Response: [ThreadView](#threadview).

### `POST /api/threads/:id/messages`

Purpose: send a message.

- Body: `{ message?, images? }`, as for `POST /api/threads`. The message `/clear` starts a new watchman session instead.
- Response: [ThreadView](#threadview), `202`. While the watchman is busy the message is queued. `/clear` answers `200`, or `409` while busy.

### `DELETE /api/threads/:id/messages/:messageId`

Purpose: cancel a queued message.

- Response: [ThreadView](#threadview). `409` when the message is not queued.

### `GET /api/threads/:id/live-calls`

Purpose: the tool calls of the watchman turn that is running.

- Response: `{ calls, running }`, where `calls` is `{ name, arg, outcome: "ok" | "error" | "refused", why, output, atMs }[]`. `{ calls: [], running: false }` when idle.

### `GET /api/messages/:id/calls`

Purpose: the tool calls behind a finished watchman reply.

- Response: as for `live-calls`, with `running: false`.

### `POST /api/threads/:id/clear`

Purpose: start a new watchman session.

- Response: [ThreadView](#threadview), or `409` while busy.

### `POST /api/threads/:id/state`

Purpose: close or reopen a conversation. Closing stops a running turn.

- Body: `{ state: "open" | "closed" }`.
- Response: [Thread](#thread).

### `POST /api/threads/:id/autonomy`

Purpose: choose whether the watchman proposes changes or applies them.

- Body: `{ autonomy: "propose" | "go" }`.
- Response: [Thread](#thread).

### `POST /api/watchman-turns/:id/stop`

Purpose: stop a running watchman turn.

- Response: `{ stopped: true }`, or `409`.

### `POST /api/watchman-turns/:id/withdraw`

Purpose: stop a turn and take back the messages it was answering.

- Response: `{ texts: string[] }`, or `409` when it is too late.

### `POST /api/proposals/:id/apply`

Purpose: apply a proposal (Go).

- Response: `{ proposal: Proposal, result: { repos: string[], environments: string[], projects: string[], units: { [project]: string[] } } }` ([Proposal](#thread)).

### `POST /api/proposals/:id/discard`

Purpose: discard a proposal.

- Body: `{ reason? }`.
- Response: [Proposal](#thread).

### `GET /api/mentions`

Purpose: suggest `@` mentions.

- Query: `q?`, the typed text.
- Response: `{ token, kind: "project" | "unit" | "attempt" | "thread" | "repo", label }[]`.

### `GET /api/mentions/:token/messages`

Purpose: messages that mention something. `:token` is URL-encoded, for example `orders%2FU3`.

- Response: `{ threadId, messageId, role, createdAt, body }[]`, at most 100, newest first.

## Search

### `GET /api/find`

Purpose: the dashboard's header search.

- Query: `q`, the words; `per?` keeps at most that many hits of each kind.
- Response: `{ query, total, counts: { [kind]: number }, hits: { kind, ref, href, title, meta, text }[] }`.

### `GET /api/search`

Purpose: full-text search over messages and handoffs.

- Query: `q`.
- Response: at most 50 of `{ kind, projectId, snippet }`, each with `messageId` when `kind` is `"message"` and `attemptId` otherwise. Matches in the snippet are wrapped in `[` `]`. Empty `q` gives `[]`.

## Repos

### `GET /api/repos`

Purpose: list registered repos.

- Response: [RepoView](#repoview)`[]`.

### `POST /api/repos`

Purpose: register a repo. The daemon clones it.

- Body: `{ source, id?, forge?, land? }`. `source` is a git URL, or the path of a bare repo on the daemon's machine. A working copy is refused. `forge` is `"gh"` or `"glab"`. `land: "push"` lands by pushing to the default branch.
- Response: `201` [RepoView](#repoview). `400` with `needsRoute: true` when you must choose `forge` or `land`. `409` when already registered.

### `GET /api/repos/suggest-id`

Purpose: the id a source would get.

- Query: `source`.
- Response: `{ id }`.

### `GET /api/repos/:id/tree`

Purpose: list the files at a ref.

- Query: `ref?`, default the trunk.
- Response: `{ head, branch, files: string[] }`.

### `GET /api/repos/:id/file`

Purpose: a file with per-line blame.

- Query: `path`, `ref?`.
- Response: `{ path, text: string | null, binary, tooLarge, blame: string[], commits: { [sha]: Commit } }` ([Commit](#change)). `blame` has one commit id per line.

### `GET /api/repos/:id/history`

Purpose: the trunk's commits.

- Query: `path?` limits to one file; `limit?` default 100.
- Response: [Commit](#change)`[]`.

### `GET /api/repos/:id/change/:sha`

Purpose: what one commit changed.

- Query: `base?`, compare against this commit instead of the first parent.
- Response: [Change](#change).

### `GET /api/repos/:id/diff-files`

Purpose: both sides of every file changed between two commits.

- Query: `base` and `head`, full 40-character commit ids, both required.
- Response: [DiffFiles](#difffiles).

### `POST /api/repos/:id/move-check`

Purpose: show what changing a repo's address would do. Changes nothing.

- Body: `{ url }`.
- Response: `{ from, to, branch, remote: "empty" | "same" | "behind" | "ahead" | "diverged" | "unreachable", commits, branches, blockers: string[] }`.

### `POST /api/repos/:id/options`

Purpose: change a repo's address or how its work lands. A new address can be pushed to.

- Body: `{ url?, route? }`. `route` is `"gh"`, `"glab"` or `"push"`.
- Response: `{ repo: Repo }` ([Repo](#repo)). `409` with `plan` when the move is blocked.

### `GET /api/repos/:id/guide`

Purpose: whether the repo has a verification guide.

- Response: `{ hasGuide: boolean, creating: { projectId, seq, state } | null }`.

### `POST /api/repos/:id/guide`

Purpose: add a unit that writes the guide.

- Body: `{ projectId, note? }`. `projectId` is required.
- Response: `{ projectId, seq }`, or `409`.

### `POST /api/repos/:id/upkeep`

Purpose: ask for the guide to be checked against the app.

- Body: `{ note? }`.
- Response: `{ asked, hasGuide, project: string | null }`. `asked` is `false` when the repo has no guide.

## Environments

### `GET /api/environments`

Purpose: list environments.

- Response: [EnvironmentView](#environmentview)`[]`.

### `POST /api/environments`

Purpose: create an environment.

- Body: `{ id, provider, capacity, name?, providerConfig? }`. `provider` is `local-process`, `docker-compose`, `kube-namespace` or `ios-sim`, as far as this daemon implements it. `capacity` is a whole number, 0 or more.
- Response: `201` [EnvironmentView](#environmentview). `409` when the id is taken.

### `GET /api/environments/:id`

Purpose: one environment with its values.

- Response: [EnvironmentView](#environmentview) plus `values: { name, value, note, source }[]`, `keep: { policy: { value, source }, hours: { value, source }, keeps: "deployed" | "directory" | null }` and `presets: { id, label, values }[]` (the value presets you can apply).

### `POST /api/environments/:id`

Purpose: change an environment.

- Body: `{ name?, capacity?, providerConfig? }`.
- Response: [EnvironmentView](#environmentview).

### `POST /api/environments/:id/delete`

Purpose: delete an environment.

- Response: `{ deleted: true }`.

### `POST /api/environments/:id/values`

Purpose: add or change a machine fact.

- Body: `{ name, value, note?, replaces?, source? }`. `replaces` is the old name when renaming.
- Response: `{ name, value, note, source }`.

### `POST /api/environments/:id/values/:name/delete`

Purpose: delete a value.

- Response: `{ deleted: boolean }`.

### `POST /api/environments/:id/presets/:preset`

Purpose: add a preset's values, leaving existing names alone.

- Response: `{ added: string[], skipped: string[] }`. `404` for an unknown preset.

### `POST /api/environments/:id/answers`

Purpose: save your answers about how the environment works.

- Body: `{ answers: { tests?, publish?, images?, run?, never?, other? } }`. Questions you leave out keep their answer.
- Response: all six answers.

### `GET /api/environments/:id/actions`

Purpose: list the environment's actions (commands agents may run).

- Response: [Action](#action)`[]`, each with `runs`: its last 5 [ActionRun](#action) entries.

### `POST /api/environments/:id/actions`

Purpose: add an action, or change one.

- Body: `{ name, use, command, repoId?, id? }`. With `id`, that action is changed. No `repoId` means every repo.
- Response: [Action](#action).

### `POST /api/actions/:id/run`

Purpose: run an action on a repo's trunk. The command runs on the daemon's machine.

- Body: `{ repoId? }`, required when the action applies to every repo.
- Response: `202` `{ started: true }`. The result appears in the action's `runs`.

### `POST /api/actions/:id/delete`

Purpose: delete an action.

- Response: `{ deleted: true }`.

### `POST /api/actions/:id/suggestion`

Purpose: accept or reject a suggested new command.

- Body: `{ accept: boolean }`.
- Response: [Action](#action).

### `GET /api/environments/:id/doctor`

Purpose: list the last 20 doctor runs.

- Response: [DoctorRun](#doctorrun)`[]`.

### `POST /api/environments/:id/doctor`

Purpose: ask the doctor to check the environment.

- Body: `{ note? }`.
- Response: `{ asked: true, repos: string[] }`.

### `GET /api/doctor-runs/:id`

Purpose: one doctor run.

- Response: [DoctorRun](#doctorrun).

### `GET /api/doctor-runs/:id/log`

Purpose: read a doctor run's log without streaming.

- Query: `from?`.
- Response: `{ lines: LogLine[], next }` ([LogLine](#logline)).

### `POST /api/doctor-runs/:id/stop`

Purpose: stop a doctor run.

- Response: `{ stopped: true }`, or `409`.

### `POST /api/leases/:id/delete-kept`

Purpose: tear down a slot a verification left running.

- Response: `{ deleted: boolean }`.

## Templates

### `GET /api/templates`

Purpose: list environment templates.

- Response: `{ name, template: Template | null, error: string | null }[]`. A Template is `{ name, description, provider, providerConfig, capacity, answers?, notes?, keep?, settings, values: { name, value, note, ask }[] }`.

### `POST /api/environments/:id/template`

Purpose: save an environment as a template.

- Body: `{ name, description?, ask? }`. `ask` lists value names to ask for on each use.
- Response: `201` `{ template: Template }`.

### `GET /api/templates/:name/export`

Purpose: export a template.

- Response: YAML text (`text/yaml`), not JSON.

### `POST /api/templates/import`

Purpose: import a template.

- Body: `{ yaml }`, the YAML as a string.
- Response: `201` Template.

### `POST /api/templates/:name/apply`

Purpose: create an environment from a template.

- Body: `{ id, name?, answers? }`. `answers` maps the asked value names to values.
- Response: `201` `{ environmentId, view: EnvironmentView }`.

### `POST /api/templates/:name/delete`

Purpose: delete a template.

- Response: the remaining templates, as for `GET /api/templates`.

## Settings, prompts and cost

### `GET /api/settings`

Purpose: the value of every setting in a context.

- Query: `project?`, `repo?`.
- Response: `{ [key]: { value, source } }`, where `source` is `default`, `global`, `environment`, `repo` or `project`.

### `GET /api/settings/overview`

Purpose: settings with their documentation, and the parallelism caps.

- Query: `scope?` is `global` (default), `environment`, `repo` or `project`; `id?` names the environment, repo or project.
- Response: `{ settings, caps }`. `settings` is `{ key, value, source, default, description, layers, group, title, help, example?, emptyMeans?, inherited?, advanced?, lines?, options? }[]`. `caps` is `{ max_parallel_agents: { running, limit }, max_parallel_per_harness: { limit, byHarness }, "project.max_in_flight": { id, running, limit }[] }`.

### `POST /api/settings`

Purpose: set a setting.

- Body: `{ scope, key, value, id? }`. `id` is needed unless `scope` is `global`.
- Response: `{ ok: true }`.

### `POST /api/settings/clear`

Purpose: remove a setting's override.

- Body: `{ scope, key, id? }`.
- Response: `{ cleared: boolean }`.

### `GET /api/settings/export`

Purpose: export all overrides.

- Response: a YAML attachment, not JSON.

### `POST /api/settings/import`

Purpose: apply exported settings.

- Body: `{ yaml }`, the YAML as a string.
- Response: `{ applied: number }`.

### `GET /api/prompts`

Purpose: the guidance and notes each role's agents get.

- Query: `project?`.
- Response: [PromptsView](#promptsview).

### `PUT /api/prompts`

Purpose: change guidance or notes.

- Body: `{ scope: "global" | "project", role, kind: "guidance" | "notes", projectId?, text? }`. `role` is `planner`, `worker`, `judge`, `lead`, `watchman`, `doctor` or `all`. `projectId` goes with `scope: "project"`. `text: null` or no `text` removes it.
- Response: [PromptsView](#promptsview).

### `GET /api/prompts/history`

Purpose: how each version of a role's prompts performed.

- Query: `project` and `role` (`planner`, `worker`, `judge` or `lead`), both required.
- Response: `{ guidance: Version[], notes: Version[] }`, where Version is `{ sha, text, current, units, sentBack, rounds, disagreements, reverted }`.

### `GET /api/cost`

Purpose: what has been spent.

- Response: `{ total, today, week, agents, watchman, doctor, reviews }`.

## Health

### `GET /api/health`

Purpose: check that the daemon answers.

- Response: `{ ok: true, home }`, where `home` is the daemon's state directory.

## Shapes

`?` marks a field that may be absent. Fields are listed by name; where the type is not obvious it is given.

### Project

`{ id, name, goal, predicate, environmentId: string | null, state: "framing" | "active" | "paused" | "closing" | "closed", mergePolicy: "auto" | "human", land: "pr" | "push" | null, andonReason: string | null, refs: string[], after: string[], phaseGate: boolean, standing: boolean, createdAt, closedAt: string | null }`

### ProjectSummary

`{ project: Project, workCounts: { [state]: number }, running, planning: boolean, maxInFlight, openGates, blocked, lastLanded: { seq, sha, at } | null, summary: string | null, lastActivityAt, costUsd, budgetUsd: number | null, unitWaits: { seq, on: { projectId, seq } }[] }`

### Unit

`{ id: number, projectId, seq, type: "plan" | "work", state: "waiting" | "building" | "judging" | "ready" | "merged" | "stuck" | "dropped", repoId, base, title, goal, acceptance: string[], proof: ({ pages: string[], isNew } | null)[], context: string[], after: number[], refs: string[], notes: string[], branch, approvedSha, mergedSha, playbook, tag, tagPushedAt, scaffold: boolean, timeboxSeconds, maxAttempts, createdByDrainId, originProposalId, runNext, heldAt, holdReason, autoMergeAt, autoMergeWaiting, createdAt, updatedAt }`. Fields with no value are `null`.

### UnitView

A [Unit](#unit) plus `request: { url, forge } | null` (its pull request), `attempts: Attempt[]`, `verdict: null` and `blockedReason: string | null`.

### Attempt

`{ id, unitId, n, agentNo, role: "planner" | "worker" | "judge" | "lead" | "watchman" | null, guidanceSha, notesSha, state: AttemptState, harness, model, pluginVersions, pid, worktreePath, branch, baseSha, headSha, handoffStatus: "done" | "stuck" | null, failureMode, exitCode, stopNote, tokensIn, tokensOut, contextPeak, costUsd, sessionId, resumesAttemptId, limitedUntil, skills: string[], missingSkills: string[], startedAt, endedAt }`. AttemptState is `queued`, `running`, `handed_off`, `failed` or `stopped`.

### Event

`{ id: number, ts, type: string, projectId: string | null, unitId: number | null, attemptId: number | null, data: object }`. `type` is a name such as `unit.state`; `data` depends on it.

### LogLine

`{ line: number, at: number | null, raw: string, events: HarnessEvent[] }`. `at` is in milliseconds since 1970. `raw` is the harness's own output line. `events` is that line parsed, each with a `kind`: `session`, `text`, `tool_call`, `tool_result`, `usage`, `user_text`, `final`, `limit`, `ignored` or `partial`.

### Gate

`{ id, projectId, unitId: number | null, kind, question, options: string[], defaultOption: string | null, state: "open" | "answered" | "defaulted" | "cancelled", answer: string | null, createdAt, resolvedAt: string | null }`

### BellItem

One of, by `kind`:

- `gate`: `{ kind, id, projectId, unit: { seq, title } | null, gate: { id, kind, question, options, defaultOption, deadline }, request: { url, forge } | null, at }`
- `blocked`: `{ kind, id, projectId, unit: { seq, title }, reason, attempts, maxAttempts, at }`
- `proposal`: `{ kind, id, threadId, threadTitle, proposalId, summary, at }`

### EvidenceRun

`{ id, attemptId, at: "base" | "head", sha, label, page: string | null, filesDeleted, command, exitCode: number | null, timedOut, tampered, durationMs, stdoutArtifactId: number | null, stderrArtifactId: number | null }`

### Shot

`{ name, subject, variant, change: "new" | "changed" | "slight" | "same" | "comparing", percent: number | null, top, after, before: number | null, runId, attemptId }`. `after` and `before` are artifact ids for `GET /api/artifacts/:id`. `top` is where the change starts, as a share of the picture's width. `before` is `null` when there is no earlier picture.

### Steer

`{ id, attemptId, body, state: "pending" | "sent" | "delivered" | "undelivered", reason, logLine, createdAt, deliveredAt }`

### Thread

Thread: `{ id, title, autonomy: "propose" | "go", state: "open" | "closed", reported: object, projects: string[], createdAt, updatedAt }`.

Proposal: `{ id, threadId, messageId, body: object, state: "pending" | "applied" | "discarded" | "failed", result, createdAt, resolvedAt }`. A discarded proposal's `result` is `{ reason, replacedBy? }`, where `replacedBy` is the id of the proposal that replaced it. A proposal's `body.replaces` lists the pending proposals it replaced when yagura stored it.

### ThreadView

`{ thread: Thread, projects: ProjectSummary[], busy: boolean, turnId: number | null, messages, decisions, questions, proposals, session, sessionStarts: number[], queued: number[] }`

- `messages`: `{ id, threadId, role: "human" | "watchman" | "system", body, turnLog, createdAt }[]`
- `decisions`: `{ id, threadId, text, sourceMessageId, supersededBy, createdAt }[]`
- `questions`: `{ id, threadId, text, sourceMessageId, answer, resolvedMessageId, createdAt }[]`
- `proposals`: Proposal (see [Thread](#thread)) plus `routes: { [project]: { text, ok } }`
- `session`: `{ startedAt, contextPeak, rollAt } | null`
- `queued`: ids of messages waiting for the watchman

### Repo

`{ id, url, defaultBranch, forge: "none" | "glab" | "gh", path, pushConfirmed: boolean, createdAt }`

### RepoView

`{ repo: Repo, location, trunk: string | null, route: { text, confirmed }, pack: null, projects: { id, state }[], landingQueue: { projectId, seq, title, at }[], landedCount, lastLanded: { projectId, seq, title, at, sha } | null }`

### Change

Change: `{ commit: Commit, base, files: string[], stats: { [path]: { added, removed } }, diff: string, truncated: boolean }`.

Commit: `{ sha, date, subject, author, projectId: string | null, seq: number | null, verdict: string | null }`.

### DiffFiles

`{ base, head, files: { path, status: "added" | "modified" | "deleted", old, new, binary, tooLarge }[] | null, omitted: number }`. `files` is `null` when the commits cannot be compared.

### EnvironmentView

`{ environment, implemented: boolean, active, queued, projects: { id, state }[], kept: KeptSlot[], pausedBy: null }`

- `environment`: `{ id, name, provider, providerConfig, capacity, answers, createdAt }`
- `active`: `{ attemptId, agentNo, unit: { projectId, seq, type, title }, slot, since }[]`
- `queued`: the same without `slot`

### KeptSlot

`{ leaseId, attemptId, agentNo, unit: { projectId, seq, type, title }, until, reason, namespace: string | null, context: string | null, leaseDir: string | null }`

### Action

Action: `{ id, environmentId, repoId: string | null, name, use, command, state: "proven" | "edited" | "unproven" | "broken", author: "doctor" | "agent" | "you", authorAttemptId, reason, suggestion: { command, why } | null, lastRunId, createdAt, updatedAt }`.

ActionRun: `{ id, actionId, environmentId, repoId, sha, command, exitCode, timedOut, durationMs, output, by: "you" | "doctor" | "agent" | "yagura", attemptId, createdAt }`.

### DoctorRun

`{ id, environmentId, repoId, projectId, trigger: "setup" | "asked" | "broken", detail, state: "running" | "done" | "failed" | "stopped", pid, model, harness, contextPeak, costUsd, report: { works, fails, unknown } | null, logPath, startedAt, endedAt }`

### PromptsView

`{ projectId: string | null, allNotes: string | null, roles }`, where `roles` is `{ role, default, global, project, source, sha, notes, lastAttemptId, followUps }[]`. A project view leaves out the `watchman` role.
