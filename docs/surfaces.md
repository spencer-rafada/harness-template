# Surfaces

A **surface** is an entry point where people or other software use your agents.
Every surface is thin: it turns its channel's input into a task, starts a run through the
shared `RunManager`, shows progress, asks for approvals, and returns the result.
**No harness logic lives in a surface** — the same agents, checks, and limits apply everywhere.

```
              ┌─ HTTP API (web app, other services)
 user/app ──► ├─ MCP server (Claude, Cursor, Codex, other agents)   ──► RunManager ──► runtime ──► agent
              ├─ Discord bot (chat; same pattern for Slack, Telegram)        │
              └─ CLI (npm run task)                                         events, approvals, caps
```

## Included surfaces

| Surface | Start | Use it when |
|---|---|---|
| HTTP API | `npm run serve:http` | Your web app, a backend, or a webhook calls the agent |
| MCP server | `npm run serve:mcp` | Claude, Cursor, Codex, or another agent should use yours as a tool |
| Discord bot | `npm run serve:discord` | Users talk to the agent in chat |
| CLI | `npm run task -- --agent <name> "..."` | Local runs, scripts, cron jobs |

## HTTP API

```bash
HARNESS_API_KEYS=dev-key npm run serve:http

curl -H "authorization: Bearer dev-key" localhost:8787/v1/agents

# Short task: wait for the answer
curl -X POST -H "authorization: Bearer dev-key" -H "content-type: application/json" \
  -d '{"agent":"example-stats","task":"Falcons win rate?","wait":true}' localhost:8787/v1/runs

# Long task: start, then stream events
curl -X POST ... -d '{"agent":"example-stats","task":"..."}' localhost:8787/v1/runs   # → {runId}
curl -N -H "authorization: Bearer dev-key" localhost:8787/v1/runs/<runId>/events          # SSE

# Approve a risky action the agent asked for
curl -X POST ... -d '{"approved":true}' localhost:8787/v1/runs/<runId>/approvals/<approvalId>
```

| Endpoint | What it does |
|---|---|
| `GET /v1/agents` | List agents and their descriptions |
| `POST /v1/runs` | Start a run: `{agent, task, runtime?, wait?, budgets?, weeklyBudget?, requestKey?}` |
| `GET /v1/runs/:runId` | Status, pending approvals, result |
| `GET /v1/runs/:runId/events` | Live events (Server-Sent Events) |
| `POST /v1/runs/:runId/approvals/:approvalId` | `{approved, note?}` |
| `GET /v1/weekly-budget?key=&cap=&timeZone=` | Questions used and left this week |

Built in: API keys, rate limit per key, max concurrent runs per key, max task length,
callers only see their own runs, and cost, step and time limits: a request can lower the ones the agent
or the server sets, but not raise them ([lowest value](#server-settings)).
The API names each caller by a SHA-256 hash of its full API key, so run records don't hold the key.
The app is Hono, so it also runs on Bun, Deno, Cloudflare Workers, or inside a Next.js route.

### Sending a start again

If the reply to `POST /v1/runs` is lost, the client can't tell whether the run started. Send a `requestKey`
with every start, and the same request can be sent again without starting a second run:

```bash
curl -X POST ... -d '{"agent":"example-stats","task":"...","requestKey":"0b0e7c1e-5a55-4f43-9d0b-2f1f4a3c9d10"}' localhost:8787/v1/runs
```

- **The key:** 16 to 128 characters: letters A to Z, digits, `-` and `_`. A UUID fits. Anything else gets a 400.
  Make a new one for each new request. Keys belong to the API key that sent them.
- **Same key, same body:** the answer has the first run's `runId`, also while that run is still starting and
  after it ended. `status` is the run's status now. With `wait`, it is that run's result. The repeat takes no
  place in the weekly budget or among the runs in progress, but it counts toward requests per minute.
- **A run that ended in an error is still that run.** To try again, send a new key.
- **What counts as the same body:** every field, `wait` included. The order of the fields doesn't matter.
- **A start that was refused or failed frees its key,** so the same key can start a run later. A repeat that
  arrived while that start was going gets the same error.
- **How long:** while the run is going, and 10 minutes after it ends. Each API key holds at most 5000 keys of
  ended runs, plus one per run in progress. Past that, the key whose run ended first is forgotten early.
- **A restart forgets every key.** The same request sent after it starts a new run.
  So does one that reaches another server process.

| Status | `code` | Meaning |
|---|---|---|
| 409 | `request_key_reused` | The key was used with a different body. Nothing started |
| 410 | `run_not_kept` | The key's run ended and the server no longer has its result. Nothing started. The body has its `runId` |

A 429 without a `code` can also answer a repeat, when the client is over its requests per minute. It doesn't
say whether the first request started a run: wait, then send the same request again.

### Structured output

When an agent's `onFinish` hook returns `{ output }`, `result.output` holds it as JSON, in
`POST /v1/runs` with `wait` and in `GET /v1/runs/:runId`. No output, no field.

- `result.answer` stays the model's text, raw placeholders like `{c1}` included. The MCP server, the
  Discord bot and the CLI show `answer`, not `output`.
- The event stream doesn't carry the output. After `run_finished`, GET the run.
- If the hook throws, or its output can't be written as JSON, the run ends with `status: "error"` and
  `result.reason` says why. The HTTP status is still 200.

### A question budget per team per week

`budgets` limits one run. `weeklyBudget` limits how many questions a team gets answered in a week:

```bash
curl -X POST ... -d '{"agent":"example-stats","task":"...","wait":true,
  "weeklyBudget":{"key":"team-42","cap":20,"timeZone":"America/New_York"}}' localhost:8787/v1/runs
curl ... 'localhost:8787/v1/weekly-budget?key=team-42&cap=20&timeZone=America/New_York'
# → {"used":6,"left":14,"cap":20,"week":"2026-12-21"}
```

- **Week:** starts Monday 00:00 in `timeZone`. `week` is that Monday's date. A run belongs to the
  week it started in, even if it finishes after Monday 00:00.
- **What counts:** a run that completes with an answer that isn't blank, one from an `onLimit` hook
  included. An error, a per-run budget, failed checks, or an `onFinish` hook that returns
  `{ counts: false }` doesn't count. Only `answer` is checked for blank: if `output` ends up empty, return `counts: false` from the hook.
- **Cap:** the lower of the request's `cap` and `HARNESS_MAX_QUESTIONS_PER_WEEK`.
- **Result:** once the run ends, `result.weeklyBudget` has the same four fields. It is missing if
  the count couldn't be saved or read; the run's events then say so, and the server's stderr has
  the cause.
- **Refusal:** 429 with `{error, code, weeklyBudget}`, before any model call. The rate limit and
  concurrency limit also answer 429, without a `code`.

| `code` | Meaning |
|---|---|
| `weekly_budget_used_up` | Nothing left until Monday |
| `weekly_budget_in_progress` | Places held by running questions, or by counts that couldn't be saved, take up what is left. A running question's place comes back if it ends without counting |

Know before you rely on it:

- **One server process, on a disk that is kept.** Counts are files in `.runs/budgets/`; places held
  by running questions are in memory. Two servers can go over the cap together, and a host that
  wipes its disk on deploy sets every team back to 0.
- **Only requests that send `weeklyBudget` are limited.** Unknown fields are ignored, so a
  misspelled name runs with no weekly cap. MCP and Discord runs don't send one.
- **The key isn't tied to the API key.** Any valid API key can read or use up any team's count.
  Give API keys only to servers you trust, and have them set `key`.
- **The other limits are per API key.** If one key serves every team, all teams share
  `HARNESS_MAX_CONCURRENT_RUNS` and `HARNESS_MAX_REQUESTS_PER_MINUTE`, which also covers reads of
  `/v1/weekly-budget`.
- **A count that can't be saved keeps its place** until the server restarts or the week ends.
  Refusals can then say `weekly_budget_in_progress` with no question running.
- **A damaged count file refuses questions** for that key with 503 and names the file, instead of
  counting from 0.

## MCP server

Each agent becomes a tool `ask_<agent>` that returns a checked answer.

```bash
claude mcp add my-product -- npx tsx surfaces/mcp/server.ts
```

There is no human in this channel, so `ask` policies are denied. Keep risky agents off MCP or
give them their own approval channel.

## Discord bot

```bash
DISCORD_TOKEN=... DISCORD_AGENT=example-stats npm run serve:discord
```

Mention the bot with a task (or `agent-name: task`). It shows live progress, posts
Approve/Reject buttons when a policy asks, and replies with the answer.
Only the requester (or `DISCORD_APPROVER_ROLE`) can approve.

## Server settings

| Variable | Default | Meaning |
|---|---|---|
| `HARNESS_API_KEYS` | — | Comma list. Required when `NODE_ENV=production` |
| `HARNESS_RUNTIME` | `native` | Default runtime |
| `HARNESS_ALLOWED_RUNTIMES` | the default | Runtimes a caller may choose |
| `HARNESS_MAX_COST_PER_RUN_USD` | — | Cost limit per run (lowest value, below). Every allowed runtime must be able to enforce it (below) |
| `HARNESS_PRICE_INPUT_PER_MTOK`, `HARNESS_PRICE_OUTPUT_PER_MTOK` | — | USD per million tokens. `native` and `openai-agents` need both to report `result.costUsd`; `native` also needs both for a cost cap. They price models that aren't in the [published price table](runtimes.md#prices) |
| `HARNESS_MAX_STEPS_PER_RUN` | — | Step limit per run (lowest value, below) |
| `HARNESS_MAX_SECONDS_PER_RUN` | — | Time limit per run, in seconds (lowest value, below) |
| `HARNESS_MAX_QUESTIONS_PER_WEEK` | — | Ceiling for `weeklyBudget.cap`. Startup fails if it isn't a whole number |
| `HARNESS_MAX_CONCURRENT_RUNS` | 3 | Per API key. A run counts from its request until it ends; a start that fails gives its place back |
| `HARNESS_MAX_REQUESTS_PER_MINUTE` | 60 | Per API key |
| `HARNESS_KEEP_RUNS_DAYS` | — | HTTP server only. Deletes run folders last written more than this many days ago (below). Blank keeps every run |
| `HARNESS_LOG=json` | off | Structured JSON logs to stdout |
| `HARNESS_OTEL=1` | off | OpenTelemetry spans (set up the OTel SDK + exporter in your process) |

The `HARNESS_MAX_*` settings in this table are checked at startup: a bad value stops it with an error
naming the setting. Cost takes a number above 0. Steps, seconds, concurrent runs and requests per minute
take a whole number of 1 or more. Blank means the default in the table; for the settings with a —, that
is no server limit. Only the HTTP server reads the limits on concurrent runs and requests per minute.

**Lowest value:** for cost, steps and time, a run started through a surface gets the lowest value set by
the agent (`budgets` in its config), the request (`budgets.maxCostUsd`, `maxSteps`, `maxWallClockMs`) and
the server. When neither the agent nor the request sets steps or time, the template's default (25 steps,
5 minutes) applies, and the server's value can only lower it. There is no default cost limit.

**Time limit:** `native` checks it before each step's model call and stops a call that is still running
when it is reached. `claude-agent-sdk` and `openai-agents` signal the SDK to stop when a timer reaches it.

**Cost cap:** `native` enforces it when both prices are set to numbers above 0. `claude-agent-sdk`
enforces it without prices. `openai-agents` doesn't enforce one.

- With `HARNESS_MAX_COST_PER_RUN_USD` set, startup fails if any allowed runtime can't enforce it.
- A run whose cap can't be enforced on its runtime gets a 400 that says why, before any model call.
  That covers `budgets.maxCostUsd` in the request and in the agent's own config.
- With no cost cap, prices are optional.

[Runtimes](runtimes.md#cost-cap) says what the cost includes, and [which prices](runtimes.md#prices) it uses.

**Deleting old run folders:** with `HARNESS_KEEP_RUNS_DAYS` set, the HTTP server checks `.runs/` when it
starts and every 24 hours after. It takes a whole number of 1 or more; anything else stops startup with
an error naming the setting.

- **A deleted run can't be resumed**, and `analyze` and `improve` no longer see it.
- **Age** is the date of the newest file in the folder. A folder exactly that many days old stays.
- **Only folders named like a run id are deleted.** `budgets/`, `evals/`, `improve/` and anything else in
  `.runs/` stay, and links inside it are not followed.
- **A run this server is still running, or that waits for an approval, is kept.** So is any folder written
  since the oldest of those runs started, which covers sub-agents.
- **Use one server process per runs folder.** The server can't tell a run going in another process from
  one that crashed, so it deletes both by age.
- **A folder that can't be deleted** is logged to stderr by run id. The next check tries again, unless the
  failed delete left the folder with no files: its date is then new, so it waits that many days again.

## Observability in production

- **Traces** for every run are still written to `.runs/<runId>/`, so `analyze` and `improve` work on production runs.
  `HARNESS_KEEP_RUNS_DAYS` deletes old ones (above).
- **JSON logs** (`HARNESS_LOG=json`) are picked up by most hosts and log tools.
- **OpenTelemetry** (`HARNESS_OTEL=1`) sends one span per run, with child spans per model call
  and tool call (GenAI semantic conventions: tokens, model, tool name, errors). Point your OTel
  exporter at Honeycomb, Grafana, Datadog, Langfuse, or Jaeger.

## Add a surface

1. Create `surfaces/<name>/`.
2. Build a manager with `createManagerFromEnv()`.
3. Map: incoming message → `manager.start({ agent, task, user })`;
   events → `manager.subscribe(runId, …)`; approval UI → `manager.resolveApproval(...)`.
4. Add a test with `MockProvider` (see `tests/surfaces.test.ts`).

Good next ones: Slack (Bolt), email (inbound webhook), a queue worker (SQS, Cloud Tasks) for
long jobs, or a Next.js route in your app.

## Before you go live

- [ ] API keys set; `NODE_ENV=production`
- [ ] Budget caps set (`HARNESS_MAX_COST_PER_RUN_USD`, `HARNESS_MAX_STEPS_PER_RUN`, `HARNESS_MAX_SECONDS_PER_RUN`)
- [ ] Risky tools behind `askFor` with a real approval channel
- [ ] Logs or OTel exporting somewhere you look
- [ ] Scheduled evals on (`.github/workflows/evals.yml`)
- [ ] Using `weeklyBudget`: one server process, and `.runs/` on a disk that survives a deploy
- [ ] Runs are kept in memory: for many servers or restarts, store run records in a database
