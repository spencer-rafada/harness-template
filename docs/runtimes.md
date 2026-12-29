# Runtimes

A **runtime** is the engine that runs the agent loop: it calls the model, runs tools, and decides
when a turn ends. Everything else in this template is the **outer harness** and stays the same
whichever runtime you choose:

| Stays the same | Changes with the runtime |
|---|---|
| Agents, `shared/`, tools, skills, instructions | Who runs the loop |
| Policy, approvals, timeouts, offloading, loop detection | Built-in tools (Claude Code's Read/Bash/WebSearch...) |
| Sensors and the verify-and-retry loop | Context management (compaction, sub-agents) |
| Traces, evals, `analyze`, `improve`, lint | Which models you can use |

## The runtimes

| Runtime | Set with | Models | Good for |
|---|---|---|---|
| `native` (default) | `HARNESS_RUNTIME=native` | Any provider in `src/providers/` | Full control, learning, model-agnostic products |
| `claude-agent-sdk` | `HARNESS_RUNTIME=claude-agent-sdk` | Claude | Claude Code's mature loop, built-in tools, compaction, sub-agents |
| `openai-agents` | `HARNESS_RUNTIME=openai-agents` | OpenAI (others via the SDK's model adapters) | Teams already on the OpenAI stack |

```bash
npm run task -- --agent example-stats --runtime claude-agent-sdk "Who is stronger on Inferno?"
npm run eval  -- --agent example-stats --runtime openai-agents --repeat 2
```

In code:

```ts
import { nativeRuntime, providerFromEnv } from "./src/index.js";
import { claudeAgentSdkRuntime } from "./src/runtimes/claude-agent-sdk.js";

const runtime = claudeAgentSdkRuntime({ model: "claude-sonnet-5-5", builtinTools: ["Read", "Grep"] });
const result = await runtime.run({ agent, task });
```

## How the SDK adapters add the outer harness

- **Tools:** agent tools are exposed to the SDK (an in-process MCP server for Claude, function tools
  for OpenAI). Each call goes through the same guards as the native loop.
- **Built-in tools (Claude):** off by default. Turn on with `builtinTools` / `HARNESS_BUILTIN_TOOLS`.
  Your policy and approver still decide, through the SDK's `canUseTool`. Any tool that is not a
  harness tool or a listed built-in is denied, with or without a policy. The adapter sets
  `permissionMode: "default"` so no auto-mode classifier approves a call before `canUseTool` sees it.
- **MCP servers (Claude):** claude.ai connectors are off (`disableClaudeAiConnectors`). Without it, a
  claude.ai login also loads every connector in your org into each run, which can add hundreds of
  thousands of tokens per call and gives the agent tools you did not choose. The adapter does not use
  `strictMcpConfig`: Claude Code exits at startup with that flag when a `managed-mcp.json` is deployed.
- **Sensors:** run on the final answer. On failure, the adapter continues the same SDK session
  with the feedback, up to `maxVerifyRetries`.
- **`onFinish` hook:** runs in `finishRun`, so it works the same on every runtime: it gets the run's
  tool records, and its `output` becomes the run's `output`. An output that can't be written as JSON
  fails the run. The hook has no time limit: `maxWallClockMs` doesn't stop it.
- **`onLimit` hook:** also runs in `finishRun`, for a run that would end as `budget_exceeded`
  (see [patterns](patterns.md)), but not when the caller stopped it. Like `onFinish`, it has no time limit.
- **Budgets:** `maxSteps` → SDK max turns; `maxCostUsd` → Claude's `maxBudgetUsd`
  (see [Cost cap](#cost-cap)); `maxWallClockMs` → the SDK's abort signal
  (see [Time limit](#time-limit)).
- **Tracing:** model calls, tool calls, sensors, and results go to `.runs/<runId>/`, so evals and
  `analyze` compare runtimes fairly.

## Cost cap

`budgets.maxCostUsd` caps what one run may spend. What it needs depends on the runtime:

| Runtime | Enforces it | Needs |
|---|---|---|
| `native` | Yes | `HARNESS_PRICE_INPUT_PER_MTOK` and `HARNESS_PRICE_OUTPUT_PER_MTOK`, both above 0 |
| `claude-agent-sdk` | Yes, through the SDK's `maxBudgetUsd` (at least $0.01) | Nothing: the SDK works out the cost |
| `openai-agents` | No | — |

- **On a surface,** a cap the runtime can't enforce is refused: at startup for the server's cap, with
  a 400 for a run's cap. See [Server settings](surfaces.md#server-settings).
- **On the CLI and in evals,** there is no such check. Set both prices when an agent on `native` has a cap.
- **`native` checks before each model call,** so a run can end above its cap by the cost of its last call.
- **What `native` counts:** the tokens the provider reports for the run's own model calls. A provider
  that reports no usage counts as 0, so the cap needs one that does. Compaction summaries, sub-agent
  runs, `llmJudge` calls and calls cut off by the [time limit](#time-limit) or the caller aren't
  counted.
- **At which prices:** see [Prices](#prices).
- **Sub-agents on `native`** run without prices, so a sub-agent's own `maxCostUsd` isn't applied.

`costCapProblem` in `src/runtimes/index.ts` holds these rules.

## Prices

On `native` and `openai-agents`, a run has a cost only when `HARNESS_PRICE_INPUT_PER_MTOK` and
`HARNESS_PRICE_OUTPUT_PER_MTOK` are both set. Each model call is then priced on its own, and the run's
cost is their sum. The cost cap (on `native`), `result.costUsd`, the trace's `run_end` and the eval report
use that sum. `claude-agent-sdk` reports the SDK's own cost instead.

- **Models in the table** (`src/providers/prices.ts`) cost their published prices, read on 2026-12-25:
  uncached input, cache reads, cache writes and output each have their own. A model that costs more
  above an input size is priced by the size of each request. If your settings differ from the published
  prices, the published ones are used, and the log says so once per model.
- **Any other model** costs the two prices in the settings, with all its input at the input price. A
  model in the table with no published cached price has all its input at its published input price. The
  log says so once per model.
- **`OPENAI_BASE_URL` on another server:** the table isn't used, even for a name that is in it. That
  includes OpenAI's regional hosts.
- **`ANTHROPIC_BASE_URL` on a gateway:** the table is still used. If your gateway charges other prices,
  the cost doesn't show them.
- **The planning model** is priced as its own model.
- **A custom provider** sets `pricedAs` to an entry in the table to use its prices.
- **Not included:** batch, priority and regional prices, and prices for a longer cache lifetime.

When a price changes, update the table and the date in that file and here.

## Time limit

`budgets.maxWallClockMs` is how long one run may take. What happens at the limit depends on the runtime:

| Runtime | How it checks | A model call in progress | The run ends with |
|---|---|---|---|
| `native` | Before each model call, and with a timer during one | Its signal is aborted, and the run ends without waiting for it | `budget_exceeded`, `max time` |
| `claude-agent-sdk` | One timer for the whole run | The SDK is told to abort, and the run ends when the SDK stops | `budget_exceeded`, `max time` |
| `openai-agents` | One timer for the whole run | Same as `claude-agent-sdk` | `budget_exceeded`, `max time` |

- **What it doesn't interrupt, on any runtime:** a harness tool that is already running (it has
  `toolTimeoutMs`), a wait for a human approval, hooks and sensors. `toolTimeoutMs` doesn't cover the
  approval wait: only the approver can end it, as the [surfaces](surfaces.md)' run manager does after
  10 minutes by default. On `native`, the compaction call isn't interrupted either. A run whose last
  answer arrived in time can still complete after the limit, while its sensors and hooks run.
- **The caller's own `signal`:** `native` stops a model call for it too, and the run ends with `error`
  and the reason `aborted`. Both SDK adapters pass it to the SDK as the same abort as the limit, so a
  run stopped that way ends with `budget_exceeded` and `max time`.
- **An `onLimit` hook** can still answer a run that reached this limit, which then ends as `completed`.
- **Custom providers** get the signal as `signal` on `CompletionRequest`. Pass it to the client so the
  request stops too: the run ends either way, but a request that ignores it keeps going.
- **In the trace,** a `native` call stopped this way is a `model_call` with `cutOff: true` and no token
  counts. The provider never reported them, so they are unknown, not 0.
- **Run totals of a stopped run** (`usage`, `costUsd`, `run_end`) can read lower than what the provider
  bills. On `native` they add up finished calls only, so the call that was cut off is missing. The SDK
  adapters add usage only after an SDK run returns, so every call of an SDK run that was cut off is
  missing, finished ones included. On `claude-agent-sdk` the trace still has a `model_call` for each
  response the SDK passed on before the stop; on `openai-agents` those calls aren't in the trace either.
- **Resume:** a `native` run stopped during a call can be resumed. It makes that call again, with a new
  time limit.

## Limits of the SDK adapters

- `--resume` works with the native runtime only.
- On `claude-agent-sdk`, agent tools need a zod object input. For MCP tools, give the MCP server
  to the SDK directly and add its tool names to the adapter's allowlist (`permitted`); those calls
  skip the harness tool executor, so they get no tracing, timeouts, or loop detection.
- Native-only features: model routing (`HARNESS_PLAN_MODEL`), compaction thresholds, budget
  warnings, `beforeModel` hooks. The SDKs manage those parts themselves.

## Pick a runtime with evals, not opinions

Run the same cases on each runtime and compare pass rate, cost, and steps:

```bash
npm run eval -- --agent my-job --runtime native --repeat 3
npm run eval -- --agent my-job --runtime claude-agent-sdk --repeat 3
```

The harness a model was trained with is not always the best one for your task — measure it.

## Adding a runtime

Implement `AgentRuntime` (`src/runtimes/types.ts`): one `run()` that uses `setupRun`,
`createToolExecutor`, `checkAnswer`, and `finishRun` from `src/runtimes/common.ts`, then register it in
`src/runtimes/index.ts`. Pass `finishRun` the run's `costUsd`: add up `callCost`
(`src/providers/prices.ts`) for each model call, or use the cost your engine reports. If it enforces
`maxCostUsd`, say so in `costCapProblem` there; until then surfaces refuse a cost cap on it. Good
candidates: Google ADK, Mastra, LangGraph, Vercel AI SDK agents.
