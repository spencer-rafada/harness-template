# harness-template

A readable baseline for building **agent harnesses** in TypeScript — one harness per product, one folder per agent job.

> Agent = Model + Harness. The model is the brain; the harness is everything else.

- **Model-agnostic.** Anthropic, OpenAI, or any OpenAI-compatible API (OpenRouter, Ollama, vLLM). Add a provider in one file.
- **Tool-agnostic.** Your own zod-validated tools, MCP servers, sub-agents, or sandboxed code execution.
- **Pluggable runtimes.** Run the loop with the template's own engine (any model), the **Claude Agent SDK**, or the **OpenAI Agents SDK** — same agents, checks, and evals. See [docs/runtimes.md](docs/runtimes.md).
- **Ready-to-use surfaces.** HTTP API (with live events and approvals), MCP server, and Discord bot. See [docs/surfaces.md](docs/surfaces.md).
- **Guides, sensors, and a steering loop** built in — the framework from Fowler, Anthropic, OpenAI, LangChain, Stripe, Manus, and HumanLayer ([docs/sources.md](docs/sources.md)).

## Quick start

```bash
npm install
cp .env.example .env        # set HARNESS_PROVIDER, HARNESS_MODEL and an API key
npm run check               # typecheck + harness lint + tests (no API key needed)

npm run task   -- --agent example-stats "Who is stronger on Inferno, Falcons or Wolves?"
npm run eval    -- --agent example-stats --repeat 2
npm run analyze -- --agent example-stats
npm run improve -- --agent example-stats
```

## Commands

| Command | What it does |
|---|---|
| `npm run task -- --agent <agent> "<task>"` | One run. Prints the answer, cost, cache hit rate, trace path |
| `npm run task -- --agent <agent> --resume <runId>` | Continue a run that stopped (budget, error) |
| `... --runtime native\|claude-agent-sdk\|openai-agents` | Pick the engine for `task` and `eval` (or set `HARNESS_RUNTIME`) |
| `npm run eval -- --agent <agent> [--repeat N] [--filter tag] [--without sensor:x]` | Eval cases; flaky detection; ablation; regressions vs last run |
| `npm run eval -- --agent all --filter smoke --fail-under 1` | All agents, smoke cases only, fail on any miss (CI) |
| `npm run eval -- --agent <agent> --model <id>` | Try a new model without editing `.env` |
| `npm run compare -- --agent <agent>` | Latest report per model/runtime side by side |
| `npm run analyze -- [--agent <agent>] [--last N]` | Failure causes, tool error rates, sensors that never fire |
| `npm run improve -- --agent <agent>` | A model proposes harness changes from traces; you review and apply |
| `npm run lint:harness` | Lints instructions, tools, skills, sensors, evals (runs in CI) |
| `npm run new-agent -- <name>` | Scaffold an agent from `agents/_template` |
| `npm run serve:http` / `serve:mcp` / `serve:discord` | Start a surface |

## How it fits together

```
src/           CORE — owned by harness-template. Don't edit in product repos.
  core/        types.ts (all interfaces), loop.ts (native loop), patterns.ts (Ralph loop, pipelines)
  runtimes/    native.ts, claude-agent-sdk.ts, openai-agents.ts, common.ts (shared harness guards)
  providers/   anthropic.ts, openai.ts (OpenAI-compatible), mock.ts (tests)
  tools/       registry.ts, mcp.ts, subagent.ts, code-exec.ts (Docker / local sandbox)
  context/     prompt.ts, skills.ts, plan.ts (update_plan), compact.ts (compaction)
  state/       run-store.ts (run folder, state for resume, offloading, read_artifact)
  verify/      sensors.ts, policy.ts, approvals.ts
  observe/     tracer.ts, analyze.ts, improve.ts
  evals/       runner.ts
  lint/        harness-lint.ts
shared/        PRODUCT — tools, sensors, policy, rules every agent uses
agents/        PRODUCT — one folder per agent (one job each)
  _template/       copy this for a new agent
  example-stats/   working example: on-the-fly stats with grounded numbers
surfaces/      ENTRY POINTS — core/run-manager.ts (shared), http/, mcp/, discord/
docs/          playbook, framework, runtimes, surfaces, patterns, checklist, product setup, roadmap, sources
```

## Modules

| Stage | Module | In this template |
|---|---|---|
| 1 Core | Task spec | Eval cases; optional plan + acceptance criteria (`planning: "required"`) |
| | Agent loop | Budgets (steps, tokens, time, cost), early warnings, retry cap, loop detection, tool timeouts, parallel read-only calls, provider retries |
| | Tools | `defineTool` with teaching errors, MCP adapter, sub-agents, sandboxed code execution |
| | Sandbox | Policies: allow / deny / **ask a human** (`askFor` + `Approver`) |
| 2 Context | Context | Stable prompt + moving cache breakpoint, skills on demand, `onStart` facts, plan recitation, compaction |
| | State | Run folder, offloaded outputs, `read_artifact`, resumable `state.json` |
| 3 Quality | Verification | Computational + calibrated inferential sensors, `beforeFinish` hook |
| | Observability | JSONL traces, cache hit rate, `analyze`, JSON logs, OpenTelemetry spans |
| | Evals | Repeats, trajectory checks, custom checks, ablation, totals, regressions, scheduled CI evals |
| | Steering | `improve` proposals, harness lint, ratchet-and-prune |
| 4 Scale | Patterns | Ralph loop, pipelines (blueprints), model routing, sub-agents |
| | Runtimes | Native loop, Claude Agent SDK, OpenAI Agents SDK — compare them on the same evals |
| | Surfaces | HTTP API (SSE, approvals, auth, limits), MCP server, Discord bot |

**New here? Start with [docs/playbook.md](docs/playbook.md)** — step by step from a job to a working harness.

Details: [docs/framework.md](docs/framework.md) (why) · [docs/runtimes.md](docs/runtimes.md) (engines) · [docs/surfaces.md](docs/surfaces.md) (entry points) · [docs/cadence.md](docs/cadence.md) (when to run evals and improve) · [docs/patterns.md](docs/patterns.md) (ReAct, Ralph, feedforward/feedback, self-improvement) · [docs/roadmap.md](docs/roadmap.md) (coverage vs sources).

## Start a product

Click **Use this template** on GitHub to create `<product>-harness`, then follow [docs/product-setup.md](docs/product-setup.md) — including how to pull later template updates.

## Create an agent

```bash
npm run new-agent -- my-agent
```

Then follow [docs/new-agent-checklist.md](docs/new-agent-checklist.md). Short version: **write evals first**, then tools, then short instructions, then sensors.

## Rules this template follows

1. **Every mistake is a harness bug.** Fix the guide or sensor, not just the prompt.
2. **Ratchet and prune.** Add a rule after a real failure. Remove it when the model no longer needs it (measure with `--without`).
3. **Computational before inferential.** Code checks first; a model judge only where code can't decide.
4. **Separate generator and evaluator.** Use a different judge model when you can, and calibrate it with examples.
5. **Silent on success, verbose on failure.** Only failures go back into context.
6. **Keep errors in context.** The model learns from them.
7. **Stable prompt prefix, append-only history.** Prompt caching depends on it.
8. **Cap everything.** Steps, tokens, time, cost, retries — and warn before the cap.
9. **Short, hand-written instructions.** Long procedures go in skills. The linter enforces it.
10. **Humans steer.** Risky actions ask; harness changes are proposed, reviewed, then measured.

## Adding a provider

Implement `ModelProvider` (`src/core/types.ts`) — one `complete()` method that maps neutral messages to the provider's API and passes `req.signal` to its client — and register it in `src/providers/index.ts`.
