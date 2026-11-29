# harness-template

A small, readable baseline for building **domain-specific agent harnesses** in TypeScript.

- **Model-agnostic.** Anthropic, OpenAI, or any OpenAI-compatible API (OpenRouter, Ollama, vLLM). Add a provider in one file.
- **Tool-agnostic.** Your own tools (zod-validated) or tools from any MCP server.
- **Own loop.** No framework hides the agent loop. Every stop condition is explicit.
- **One harness per product, many domains.** Use this repo as a GitHub template for each product. Inside a product, `shared/` holds what every agent uses, and each domain (one agent job) is a folder with its own instructions, tools, sensors, skills, and evals. See [docs/product-setup.md](docs/product-setup.md).

> Agent = Model + Harness. The model is the brain; the harness is everything else.

## Quick start

```bash
npm install
cp .env.example .env        # set HARNESS_PROVIDER, HARNESS_MODEL and an API key
npm run check               # typecheck + tests (no API key needed)

npm run agent -- --domain example-stats "What is the Falcons' win rate on Mirage?"
npm run eval  -- --domain example-stats
```

Every run writes `.runs/<runId>/trace.jsonl` and `result.json`. Read traces — they are where harness improvements come from.

## Start a product

Click **Use this template** on GitHub to create `<product>-harness`, then follow [docs/product-setup.md](docs/product-setup.md) — including how to pull later template updates.

## Create a new domain

```bash
npm run new-domain -- my-domain
```

Then follow [docs/new-domain-checklist.md](docs/new-domain-checklist.md). Short version: **write evals first**, then tools, then short instructions, then sensors.

## The framework

Guides (feedforward) → agent loop → sensors (feedback), with a capped retry loop and an outer steering loop where you improve the harness. See [docs/framework.md](docs/framework.md) for the diagram and the reasoning behind each part.

| Stage | Module | What it does | Where |
|---|---|---|---|
| 1 Core | Task spec | Defines "done" | `domains/*/evals/cases.json` |
| | Agent loop | Model → tools → repeat; budgets, retry cap, loop detection | `src/core/loop.ts` |
| | Tools | Validated input, errors that teach, MCP adapter | `src/tools/` |
| | Sandbox | Policy check before any non-read-only tool | `src/verify/policy.ts` |
| 2 Context | Context | Stable system prompt, skills loaded on demand | `src/context/` |
| | State | Run folder, offloaded outputs, `read_artifact` | `src/state/run-store.ts` |
| 3 Quality | Verification | Computational + inferential sensors, feedback loop | `src/verify/sensors.ts` |
| | Observability | JSONL trace: tokens, latency, tool calls, sensors | `src/observe/tracer.ts` |
| | Evals | Fixed cases, pass rate, regressions vs last run | `src/evals/runner.ts` |
| 4 Scale | Orchestration, surfaces | Add when stages 1–3 work (see below) | — |

## Project layout

```
src/           CORE — owned by harness-template. Don't edit in product repos.
  core/        types.ts (all interfaces), loop.ts (the agent loop)
  providers/   anthropic.ts, openai.ts (OpenAI-compatible), mock.ts (tests)
  tools/       registry.ts (defineTool), mcp.ts (MCP adapter)
  context/     prompt.ts (system prompt), skills.ts (progressive disclosure)
  state/       run-store.ts (run folder, offloading, read_artifact)
  verify/      sensors.ts, policy.ts
  observe/     tracer.ts
  evals/       runner.ts
  cli.ts
shared/        PRODUCT — tools, sensors, policy, rules every domain uses
domains/       PRODUCT — one folder per agent job
  _template/       copy this for a new domain
  example-stats/   working example: on-the-fly stats with grounded numbers
docs/              framework, checklist, sources
tests/             loop + sensor tests with the mock provider
```

## Rules this template follows

1. **Every mistake is a harness bug.** Fix the guide or sensor, not just the prompt.
2. **Ratchet and prune.** Add a rule after a real failure. Remove it when a newer model no longer needs it.
3. **Computational before inferential.** Code checks first; a model judge only where code can't decide.
4. **Separate generator and evaluator.** Use a different judge model when you can (`HARNESS_JUDGE_*`).
5. **Silent on success, verbose on failure.** Only failures go back into context.
6. **Keep errors in context.** The model learns from them; don't retry silently.
7. **Stable prompt prefix.** No timestamps or ids in the system prompt (prompt caching).
8. **Cap everything.** Steps, tokens, time, cost, verification retries.
9. **Short, hand-written instructions.** Long procedures go in skills.
10. **Measure.** Run evals after every harness change.

## Stage 4: when you need it

Not built in on purpose — add these when a real failure asks for them:

- **Fixed steps + agent steps** (Stripe "blueprints"): wrap `runAgent` in plain code, e.g. `lint → agent fix → test → agent fix → stop`.
- **Sub-agents** as context firewalls: a tool that calls `runAgent` with a narrow domain and returns a short, cited answer.
- **Surfaces**: web, Discord, Slack, or MCP server — all call `runAgent`. The harness stays the same.

## Adding a provider

Implement `ModelProvider` (`src/core/types.ts`) — one `complete()` method that maps neutral messages to the provider's API — and register it in `src/providers/index.ts`.
