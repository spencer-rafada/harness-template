# Loop patterns and techniques

Where each technique from the sources lives in this template.

## Loop patterns

| Pattern | What it is | Here |
|---|---|---|
| **ReAct** | Reason → act (tool) → observe → repeat | `runAgent`. Native tool calling *is* ReAct. |
| **Self-verification loop** | Agent answers → checks run → feedback → fix | Sensors + `maxVerifyRetries` in `runAgent` |
| **Ralph loop** | Rerun the same goal in a fresh context until an external check passes; state lives in files | `ralphLoop()` in `src/core/patterns.ts` |
| **Blueprint / pipeline** (Stripe) | Fixed code steps + agent steps + checks with capped retries | `pipeline()` in `src/core/patterns.ts` |
| **Planner → generator → evaluator** (Anthropic) | Plan with acceptance criteria, build, separate judge | `planning: "required"` + `llmJudge` (gets the criteria) |
| **Sub-agents** (context firewall) | Child agent in its own context returns a short cited answer | `subagentTool()` |
| **Reasoning sandwich** (LangChain) | Strong model to plan/rethink, cheaper model to act | `routing: { plan }` / `HARNESS_PLAN_MODEL` |
| **Resume / long-running** (Anthropic #1) | Continue a run across sessions from saved state | `--resume <runId>`, `state.json`, `plan.json` |

```ts
// Ralph loop: keep going until the tests pass, max 5 fresh-context iterations.
await ralphLoop({
  provider, agent, task: "Make all tests in tests/api pass",
  maxIterations: 5,
  isDone: async () => (await runTests()).ok,           // code decides, not the model
  handoff: () => readFileSync("progress.md", "utf8"),   // state lives in files
});

// Pipeline: code where the path is known, agent where judgment is needed.
await pipeline({ provider, steps: [
  { kind: "code",  name: "lint",  run: () => runLinterAutofix() },
  { kind: "agent", name: "fix",   agent: fixer, task: (s) => `Fix: ${s.lastProblem ?? "lint errors"}` },
  { kind: "check", name: "tests", run: () => testsFailing(), retryFrom: "fix", maxRetries: 1 },
]});
```

## Feedforward (guides — before the agent acts)

| Technique | Here |
|---|---|
| Short hand-written instructions | `agents/*/instructions.md`, linted (`npm run lint:harness`) |
| Progressive disclosure | Skills (`load_skill`) |
| Startup context | `hooks.onStart` |
| Choose the text the model reads | `modelTask(task)` returns the text the agent's model reads in place of the task, such as one field of a JSON task. Hooks, sensors, the trace and the saved state still get the task, so a sensor that calls a model (`llmJudge`) sends that model the whole task. `read_artifact` then opens only the run's `artifacts/` |
| Plan + acceptance criteria | `update_plan` tool |
| Clear tools with teaching errors | `defineTool` + registry |
| Product-wide rules | `shared/index.ts` → `sharedInstructions` |

## Feedback (sensors — after the agent acts)

| Technique | Here |
|---|---|
| Computational checks, silent on pass | `groundedNumbers`, `requirePattern`, `answerLength`, custom sensors |
| Numbers filled by code, not the model | `groundedClaims({ run, decided })` fails while a placeholder like `{c1}` is unbound or refused, or a sentence holds a number no count filled; `fillClaims` returns the answer with each placeholder replaced by "N of M" and those sentences removed. The run's `answer` stays the model's text, so call `fillClaims` in `onFinish` and return the filled text as `output` |
| Inferential judge, separate model, calibrated | `llmJudge({ judge, rubric, examples })` |
| Hooks as checks | `hooks.afterTool`, `hooks.beforeFinish` |
| Code on the finished answer | `hooks.onFinish(ctx, answer, toolRecords)`: runs once, after the checks pass. Return `{ output }` to give the run a structured result ([over HTTP](surfaces.md#structured-output) too), and `{ counts: false }` when the run shouldn't use up a question in a [weekly budget](surfaces.md#a-question-budget-per-team-per-week); a throw fails the run with its message |
| Counts checked against a person's marks | `countsMatchMarks({ file, counts })` in `evalChecks`, named by an eval case |
| Loop detection | same input (`loopThreshold`) and same tool (`maxCallsPerTool`) |
| Budget warnings | `warnAtFraction` for steps and time; `warnAtSpendFraction` for cost and input tokens (`native` only, off by default). A run gets one warning |
| An answer at a limit | `hooks.onLimit(ctx, lastText, toolRecords)`: runs when a run reaches a limit. Return an answer built from what the run has. It goes through `beforeFinish` and the sensors like any other, with no retry; when it passes, the run is `completed`, `reason` still names the limit, and `onFinish` runs. Without the hook, an answer or a pass, the run ends as `budget_exceeded` |
| Keep errors in context | Tool errors stay in history; never retried silently |
| Human approval | `askFor(...)` policy + `Approver` |

## Self-improvement (the steering loop)

The harness improves through a loop you run, not by the agent rewriting itself:

```
run / eval ──► traces ──► npm run analyze ──► npm run improve ──► you review ──► apply ──► npm run eval
                              (causes,           (model proposes        (ratchet:
                           sensor fire rates)     changes + removals)    add or prune)
```

- `npm run analyze` groups failures by cause, shows tool error rates, and flags sensors that never fire.
- `npm run improve` asks a model for proposals with evidence and a verify step. It writes a file; it never edits code.
- `npm run eval -- --without sensor:x` (ablation) checks whether a part still earns its place.
- `npm run eval -- --repeat 3` shows flaky cases.

Why human-in-the-loop: automatic harness edits overfit to single cases (LangChain warns about this),
and every rule should trace back to a real failure.
