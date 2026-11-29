# Gap analysis and roadmap

Each finding from the sources (docs/sources.md) checked against this template.
Status: ✅ done · 🟡 partial · ❌ missing. Priority: P1 add next · P2 when a domain needs it · P3 later.

## Agent loop

| Finding | Source | Status | Gap → addition | Pri |
|---|---|---|---|---|
| Hard caps: steps, tokens, time, cost | Stripe, LangChain | ✅ | — | |
| Retry cap after failed checks | Stripe | ✅ | — | |
| Loop detection | LangChain | 🟡 | Only exact repeats. Add "same tool N times, any input" (LangChain counts edits per file) | P1 |
| Time-budget warnings | LangChain | ❌ | Tell the agent when 75% of steps/time is used: "start verifying, then finish" | P1 |
| Lifecycle hooks / middleware | LangChain, HumanLayer, Addy | 🟡 | Only `policy`. Add hooks: `onStart`, `beforeModel`, `afterTool`, `beforeFinish` | P1 |
| Startup context injection | LangChain (LocalContextMiddleware) | ❌ | `onStart` hook adds environment facts (data freshness, available tables) to the first message | P1 |
| Tool timeouts | general | ❌ | Per-tool timeout with a teaching error | P1 |
| Provider retries on 429/5xx | general | 🟡 | SDKs retry 2× by default; make it configurable | P2 |
| Model routing per phase ("reasoning sandwich") | LangChain | ❌ | Optional providers for `plan`, `act`, `verify` | P2 |
| Parallel tool calls, streaming | general | ❌ | Run independent read-only calls in parallel; stream text to surfaces | P3 |

## Tools and sandbox

| Finding | Source | Status | Gap → addition | Pri |
|---|---|---|---|---|
| Few focused tools, teaching errors, schemas | Addy, HumanLayer, OpenAI | ✅ | — | |
| MCP with allow-list | HumanLayer | ✅ | — | |
| Ask a human before risky actions | Horthy, Stripe | ❌ | Policy decision `ask` with an approval callback (CLI prompt, Slack, web) | P1 |
| Code execution in a sandbox | Trivedy, Addy | ❌ | `codeExecTool` behind a `Sandbox` interface (Docker / E2B / remote). Key for on-the-fly analysis | P2 |
| Small default tool set + optional sets | Stripe | 🟡 | `shared/` vs domain covers it; add named toolsets a domain opts into | P3 |

## Context and state

| Finding | Source | Status | Gap → addition | Pri |
|---|---|---|---|---|
| Stable prefix, append-only history | Manus | ✅ | — | |
| Cache breakpoint on conversation tail | Manus | ❌ | Only the system prompt is cached. Add a moving breakpoint on the last message (Anthropic) | P1 |
| Report cache hit rate | Manus ("the #1 metric") | 🟡 | Tracked, not reported. Show in run summary and eval report | P1 |
| Offload big outputs, restorable | Manus, Trivedy | ✅ | — | |
| Skills (progressive disclosure) | HumanLayer, Trivedy | ✅ | — | |
| Plan / todo recitation | Manus, Trivedy | ❌ | Built-in `update_plan` tool; plan kept at the end of context | P2 |
| Compaction | Addy, Trivedy, O'Reilly | ❌ | Summarize old turns when input tokens pass a threshold; keep errors and the plan | P2 |
| Sub-agents as context firewalls | HumanLayer, Trivedy | ❌ | `subagentTool(domain)`: runs another domain, returns a short cited answer | P2 |
| Long-running work across sessions | Anthropic #1 | ❌ | Initializer + `progress.json` + `feature_list.json` + resume a run | P3 |

## Verification

| Finding | Source | Status | Gap → addition | Pri |
|---|---|---|---|---|
| Computational sensors first, silent on pass | Fowler, HumanLayer | ✅ | — | |
| Separate judge model | Anthropic #2 | ✅ | `HARNESS_JUDGE_*` | |
| Calibrate the judge with examples | Anthropic #2 | ❌ | `llmJudge({ examples })`: few-shot graded examples | P1 |
| Agree "done" before work (sprint contract) | Anthropic #2, Horthy | 🟡 | Only via eval cases. Optional plan step: agent writes acceptance criteria, judge checks against them | P2 |
| Blueprints: fixed steps + agent steps | Stripe | ❌ | `pipeline()` helper: `[code step] → [agent step] → [check] → …` | P2 |
| Drift / runtime sensors | Fowler | ❌ | Sample production runs, judge them, alert on drop | P3 |

## Observability, evals, steering

| Finding | Source | Status | Gap → addition | Pri |
|---|---|---|---|---|
| Trace every run | all | ✅ | — | |
| Eval pass rate + regressions | LangChain, Hamel | ✅ | — | |
| Repeat each case N times (models vary) | Hamel, general | ❌ | `--repeat N`; report pass rate and consistency per case | P1 |
| Cost, latency, cache in eval report | LangChain | 🟡 | Per case only. Add totals and averages | P1 |
| Trajectory checks (tool order, no errors, max tool calls) | O'Reilly | 🟡 | Add check types `tool_order`, `no_tool_errors`, `max_tool_calls` | P1 |
| Error analysis from traces | LangChain, Hamel | ❌ | `npm run analyze`: group failures by sensor, tool error, budget, loop; optional LLM summary | P1 |
| "Does a sensor ever fire?" | Fowler | ❌ | Sensor fire-rate report from traces; flag sensors that never fire | P1 |
| Lint the harness itself | HumanLayer, OpenAI | ❌ | `npm run lint:harness`: instructions length, tool/skill descriptions, ≥5 eval cases, in CI | P1 |
| Ablation: remove one part, measure | Anthropic #2 | ❌ | `npm run eval -- --without sensor:x` | P2 |
| Judge agrees with human labels | Hamel | ❌ | Label a few outputs; report judge–human agreement | P3 |

## Suggested build order

1. **Robust loop:** hooks, time warnings, tool timeouts, broader loop detection, `ask` approvals.
2. **Better evals:** repeats, trajectory checks, totals, cache hit rate.
3. **Steering tools:** `analyze`, sensor fire-rate, harness linter, judge few-shot.
4. **When a domain needs it:** code sandbox, sub-agents, plan tool, compaction, pipelines, model routing.
5. **Later:** long-running sessions, streaming, parallel tools, production drift.
