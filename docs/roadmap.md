# Coverage and roadmap

Each finding from the sources (docs/sources.md) checked against this template.
✅ built · 🟡 partial · ❌ not built.

## Agent loop
| Finding | Source | Status | Where |
|---|---|---|---|
| Hard caps: steps, tokens, time, cost | Stripe, LangChain | ✅ | `Budgets`, `loop.ts` |
| Retry cap after failed checks | Stripe | ✅ | `maxVerifyRetries` |
| Loop detection (same input, same tool) | LangChain | ✅ | `loopThreshold`, `maxCallsPerTool` |
| Time/step/spend budget warnings | LangChain | ✅ | `warnAtFraction`, `warnAtSpendFraction` |
| Lifecycle hooks / middleware | LangChain, HumanLayer | ✅ | `hooks` (onStart, beforeModel, afterTool, beforeFinish, onFinish, onLimit, onEvent) |
| Startup context injection | LangChain | ✅ | `hooks.onStart` |
| Tool timeouts | general | ✅ | `toolTimeoutMs`, `tool.timeoutMs` |
| Provider retries with backoff | general | ✅ | `HARNESS_MAX_RETRIES` |
| Model routing ("reasoning sandwich") | LangChain | ✅ | `routing.plan`, `HARNESS_PLAN_MODEL` |
| Parallel tool calls | general | ✅ | read-only calls run in parallel |
| ReAct | — | ✅ | `runAgent` |
| Ralph loop | Addy, Trivedy, Anthropic | ✅ | `ralphLoop()` |
| Pluggable runtimes (build on provider harnesses) | Fowler (outer harness), HumanLayer | ✅ | `src/runtimes/` — native, Claude Agent SDK, OpenAI Agents SDK |
| Streaming to a UI | general | 🟡 | Events per step over SSE (`surfaces/http`); not token by token |
| Surfaces (API, MCP, chat) with approvals | Stripe (Slack-triggered), Horthy | ✅ | `surfaces/` |
| Export to log/trace tools | LangChain (LangSmith), general | ✅ | `jsonLogExporter`, `otelExporter` |

## Tools and sandbox
| Finding | Source | Status | Where |
|---|---|---|---|
| Few focused tools, teaching errors, schemas | Addy, HumanLayer, OpenAI | ✅ | `defineTool`, registry |
| MCP with allow-list | HumanLayer | ✅ | `connectMcp` |
| Ask a human before risky actions | Horthy, Stripe | ✅ | `askFor`, `Approver`, `cliApprover` |
| Code execution in a sandbox | Trivedy, Addy | ✅ | `codeExecTool`, `DockerSandbox` |
| Sub-agents as context firewalls | HumanLayer, Trivedy | ✅ | `subagentTool` |
| Named toolsets an agent opts into | Stripe | 🟡 | `shared/` vs agent tools |

## Context and state
| Finding | Source | Status | Where |
|---|---|---|---|
| Stable prefix, append-only history | Manus | ✅ | `prompt.ts`, loop |
| Moving cache breakpoint + cache hit rate | Manus | ✅ | `anthropic.ts`, `RunResult.cacheHitRate` |
| Offload big outputs, restorable | Manus, Trivedy | ✅ | `offloadIfLarge`, `read_artifact` |
| Skills (progressive disclosure) | HumanLayer, Trivedy | ✅ | `skills.ts` |
| Plan / todo recitation | Manus, Trivedy | ✅ | `update_plan` |
| Compaction | Addy, Trivedy | ✅ | `compact.ts` |
| Resume across sessions | Anthropic #1 | ✅ | `state.json`, `--resume` |
| Initializer + feature list for multi-day builds | Anthropic #1 | 🟡 | Compose with `pipeline` + `ralphLoop` (see docs/patterns.md) |

## Verification
| Finding | Source | Status | Where |
|---|---|---|---|
| Computational sensors first, silent on pass | Fowler, HumanLayer | ✅ | `sensors.ts` |
| Separate, calibrated judge | Anthropic #2 | ✅ | `llmJudge({ examples })`, `HARNESS_JUDGE_*` |
| Sprint contract (agree "done" first) | Anthropic #2, Horthy | ✅ | `planning: "required"` |
| Blueprints: fixed + agent steps | Stripe | ✅ | `pipeline()` |
| Drift / runtime sensors | Fowler | 🟡 | Scheduled evals (`.github/workflows/evals.yml`); no live-traffic sampling yet |

## Evals and steering
| Finding | Source | Status | Where |
|---|---|---|---|
| Pass rate, regressions | LangChain, Hamel | ✅ | `runner.ts` |
| Repeats + flaky detection | Hamel | ✅ | `--repeat` |
| Trajectory checks | O'Reilly | ✅ | `tool_order`, `no_tool_errors`, `max_tool_calls`, `tool_not_called` |
| Custom checks, counts against a person's marks | — | ✅ | `evalChecks`, `marks.ts` |
| Cost, latency, cache totals | LangChain, Manus | ✅ | eval report totals |
| Error analysis from traces | LangChain, Hamel | ✅ | `npm run analyze` |
| Sensor fire rate ("does it ever fire?") | Fowler | ✅ | `npm run analyze` |
| Lint the harness | HumanLayer, OpenAI | ✅ | `npm run lint:harness` (in `check` and CI) |
| Ablation | Anthropic #2 | ✅ | `--without` |
| Operating cadence: PR smoke evals, weekly evals, monthly review, model change protocol | Anthropic, O'Reilly, LangChain, Hamel | ✅ | `docs/cadence.md`, `.github/workflows/` |
| Self-improvement proposals | LangChain, OpenAI, AHE paper | ✅ | `npm run improve` (human reviews) |
| Judge agrees with human labels | Hamel | ❌ | Next: label a sample, report agreement |

## Not built on purpose (add when a real need shows up)
- Token streaming in providers (surface concern).
- Live production sampling + alerts (needs your hosting and logging stack).
- Judge–human agreement reports (needs labeled data first).
