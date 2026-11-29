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
| `POST /v1/runs` | Start a run: `{agent, task, runtime?, wait?, budgets?}` |
| `GET /v1/runs/:runId` | Status, pending approvals, result |
| `GET /v1/runs/:runId/events` | Live events (Server-Sent Events) |
| `POST /v1/runs/:runId/approvals/:approvalId` | `{approved, note?}` |

Built in: API keys, rate limit per key, max concurrent runs per key, max task length,
callers only see their own runs, and server-side budget caps a request can lower but not raise.
The app is Hono, so it also runs on Bun, Deno, Cloudflare Workers, or inside a Next.js route.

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
| `HARNESS_MAX_COST_PER_RUN_USD` | — | Cap per run (needs prices set) |
| `HARNESS_MAX_STEPS_PER_RUN` | — | Cap per run |
| `HARNESS_MAX_CONCURRENT_RUNS` | 3 | Per API key |
| `HARNESS_MAX_REQUESTS_PER_MINUTE` | 60 | Per API key |
| `HARNESS_LOG=json` | off | Structured JSON logs to stdout |
| `HARNESS_OTEL=1` | off | OpenTelemetry spans (set up the OTel SDK + exporter in your process) |

## Observability in production

- **Traces** for every run are still written to `.runs/<runId>/`, so `analyze` and `improve` work on production runs.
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
- [ ] Budget caps set (`HARNESS_MAX_COST_PER_RUN_USD`, `HARNESS_MAX_STEPS_PER_RUN`)
- [ ] Risky tools behind `askFor` with a real approval channel
- [ ] Logs or OTel exporting somewhere you look
- [ ] Scheduled evals on (`.github/workflows/evals.yml`)
- [ ] Runs are kept in memory: for many servers or restarts, store run records in a database
