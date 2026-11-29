# Operating cadence: when to run evals and improve the harness

A harness is never "done". Models change, users change, and every harness part encodes an
assumption that can expire. This page says **what to run, when, and what to do with the result.**

## The rhythm at a glance

| When | What | Command / automation | Cost | You do |
|---|---|---|---|---|
| Every change to an agent, `shared/`, or `src/` | Lint + tests | `npm run check` (CI) | Free | Fix before merge |
| Every pull request | **Smoke evals** (cases tagged `smoke`) | `evals-pr.yml` | Small | Fix any miss before merge |
| Weekly | **Full evals**, 2 trials, + error analysis | `evals.yml` (Mondays) | Medium | Read the report (5 min) |
| Weekly | Read 5 real traces end to end | `npm run analyze`, `.runs/` | Free | Note new failure patterns |
| Every real failure (user report, bad trace) | **Add an eval case** | edit `evals/cases.json` | Free | Ratchet: fix the harness, rerun |
| Monthly | **Improvement review** | `improve.yml` → opens an issue | Medium | Apply, reject, or defer each proposal |
| Monthly | **Prune**: ablate one part per agent | `npm run eval -- --without …` | Medium | Delete parts that don't help |
| New model released | **Model change protocol** (below) | `evals.yml` with `model` input | Medium–high | Decide: switch, wait, or retune |
| Quarterly | Refresh the eval set | review `cases.json` | Free | Drop stale cases, add new user jobs |

Rule of thumb: **evals run on a schedule; improvement is reviewed by a person.**
Automatic harness edits overfit to single cases, so proposals become an issue, not a commit.

## Triggers that skip the schedule

Run full evals right away when any of these happen:

- A provider announces a new model or a model update (even a "minor" one).
- You change a tool's output format, a sensor, instructions, or skills.
- You switch runtime (`native` ↔ `claude-agent-sdk` ↔ `openai-agents`).
- Pass rate drops, cost per run jumps, or flaky cases appear in the weekly report.
- Users report a bad answer (turn it into an eval case first, then run).

## Model change protocol

When a new model comes out, don't switch on the release notes. Measure.

1. **Baseline.** Make sure there is a recent report for the current model (`npm run compare -- --agent <a>`).
2. **Try it.** Run the full evals with the new model, 3 trials:
   `npm run eval -- --agent all --model <new-model> --repeat 3`
   (or run the `evals` workflow with the `model` input).
3. **Compare.** `npm run compare -- --agent <a>` for each agent: pass rate, flaky cases, steps, time, cost per trial, cache hit rate.
4. **Read traces** of any case that changed (pass → fail or fail → pass).
5. **Prune.** With the new model, remove one harness part at a time and rerun:
   `npm run eval -- --agent <a> --model <new-model> --without sensor:<name>` (also `planning`, `skills`, `hooks`).
   If the score holds, the model no longer needs that part — delete it.
6. **Add.** If the new model can do something the old one couldn't, add an eval case for it and,
   if needed, a new tool or skill to use it.
7. **Decide.** Switch when pass rate is equal or better and cost/latency fit your budget.
   Update `HARNESS_MODEL` (and the repo variable for CI). Keep the old model's report for rollback.
8. **Watch.** Check the next two weekly reports closely.

Also re-check the judge model: a new judge can grade differently. Rerun a few graded examples
(`llmJudge({ examples })`) and make sure verdicts still match yours.

## How to read the weekly report

| Signal | Likely cause | Action |
|---|---|---|
| Pass rate dropped, nothing changed in the repo | Provider updated the model | Run the model change protocol |
| New flaky cases | Instructions too vague, or a judge that wavers | Tighten the instruction or sensor; add judge examples |
| Same failure cause on top for 2+ weeks | Harness gap | Fix that cause first (one change), rerun |
| A sensor never fires | Strong quality, or a weak check | Make the check stricter, or ablate it |
| Steps or cost creeping up | Tool outputs too big, loops, missing tool | Check tool error rates and loops in `analyze` |
| 100% pass for weeks | Eval set too easy | Add harder cases from real traces |

## Budget for evals

Evals cost money. Keep them proportional:

- **Smoke set:** 2–5 cases per agent, 1 trial. Runs on every PR.
- **Full set:** 10–30 cases per agent, 2 trials weekly, 3 trials for model changes.
- Use a cheaper judge model where it agrees with you, and set `HARNESS_PRICE_*` so reports show cost.
- If evals are too costly, cut cases that never fail and never change — not the trials on cases that matter.

## Local models: free, but not a substitute

Evals measure **this harness with this model**. A different model gives different results, so a
local model can't tell you how your production model will score. Use each for what it's good at:

| Use a local model for | Use your production model for |
|---|---|
| Building and debugging tools, schemas, sensors, surfaces | Weekly evals and release decisions |
| Catching crashes, broken tools, invalid inputs | Pass-rate thresholds (`--fail-under`) on main |
| Fast iteration on instructions before a real run | Model change protocol and runtime comparisons |
| PR smoke evals when you need $0 CI (looser threshold) | Judging quality (`llmJudge`) |

Run one with any OpenAI-compatible server (Ollama, LM Studio, vLLM):

```bash
# .env.local-style overrides
HARNESS_PROVIDER=openai
OPENAI_BASE_URL=http://localhost:11434/v1   # Ollama
HARNESS_MODEL=<a local model with good tool calling>
npm run eval -- --agent all --filter smoke
```

Notes:
- Pick a local model that supports tool calling well; weak tool calling shows up as tool errors in `analyze`.
- Reports are kept per model, so local runs never mix with production baselines (`npm run compare`).
- Computational sensors (`groundedNumbers`, patterns) cost nothing with any model. Inferential judges
  on a local model are less reliable — check them against a few of your own verdicts first.
- Mixing is fine: `HARNESS_PLAN_MODEL` on a hosted model, acting on a local one — but measure it.

## Setup checklist

- [ ] Tag 2–5 fast, important cases per agent with `"smoke"` (the linter warns if none).
- [ ] Add repo secrets (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and variables (`HARNESS_PROVIDER`, `HARNESS_MODEL`, optional judge/plan models).
- [ ] Enable the `evals`, `evals-pr`, and `improve` workflows.
- [ ] Put a 15-minute weekly slot on your calendar to read the report.
- [ ] Put a 30-minute monthly slot to review the improvement issue.
