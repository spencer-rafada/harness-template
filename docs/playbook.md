# Playbook: from a job to a working harness

Use this for any agent job: a task at work, a side project, or a new startup idea.
The order matters: **do it by hand → write evals → build the harness → measure → steer.**

---

## Step 0 — Do the job by hand

- [ ] Pick **one** job, for **one** user, with **one** clear output.
      Good: "Draft a reply to a supplier invoice dispute." Too broad: "Handle accounting."
- [ ] Do it yourself 3–5 times. For each, write down:
      the input · each step · the data and tools you used · how you knew it was right · the output.
- [ ] Set an appetite: how much time the first version gets before you check results and re-pitch.
- [ ] Place the job on the grid (docs/framework.md): how many actions × how much context.
      Low/low jobs need a tiny harness. Don't build what the job doesn't need.

> Startup ideas: don't build before someone pays (or commits). The by-hand work is how you
> learn which tools and checks matter — and it is your first eval set.

## Step 1 — Create the repo

- New product: GitHub → `harness-template` → **Use this template** → `<product>-harness`,
  then follow `docs/product-setup.md` (set up `shared/`, add the `template` remote).
- New job in an existing product: `npm run new-agent -- <job>`.

## Step 2 — Write evals first

- [ ] 5–20 real tasks from Step 0 in `agents/<job>/evals/cases.json`.
- [ ] Each case has checks on the **answer** (`contains`, `regex`, `judge`) and the **path**
      (`tool_called`, `tool_order`, `no_tool_errors`, `max_tool_calls`).
- [ ] A check only your code can do: register it in the agent's `evalChecks` and name it in the case,
      `{ "type": "custom", "name": "marks" }`. It returns `{ pass, feedback }`.
- [ ] Where a person has marked the right counts, use `countsMatchMarks({ file, counts })` as that check.
      The marks file is `{ "<case id>": { "went_b": "3 of 3" } }`. A marked count that differs or is
      missing from the run fails; a count nobody marked is ignored.
- [ ] Include edge cases: missing data, an unclear request, something the agent must refuse.

## Step 3 — Map the job to the harness

For every step you did by hand:

| Question | Becomes |
|---|---|
| What data did I read? | A read-only tool |
| What did I change or send? | A write tool + `askFor` approval |
| What must never happen? | A `denyPatterns` rule |
| How did I know it was good? | A sensor |
| What did I need to know up front? | `hooks.onStart` |
| What procedure did I follow? | A skill |

## Step 4 — Build the tools

- [ ] Start with 2–5 tools. Read-only first.
- [ ] Shared by every job in the product → `shared/tools.ts`. Only this job → `agents/<job>/tools.ts`.
- [ ] Clear names, descriptions with an example, errors that say how to fix the problem.
- [ ] Analysis on the fly → `codeExecTool({ sandbox: new DockerSandbox({ dataDir }) })`.
- [ ] Prefer a CLI or API the model already knows over a custom wrapper.

## Step 5 — Write the guides

- [ ] `instructions.md`: under 40 lines, hand-written. Every line has a reason.
- [ ] Long procedures → `skills/<name>/SKILL.md` (loaded only when needed).
- [ ] Long or high-stakes job → `planning: "required"` (plan + acceptance criteria first).

## Step 6 — Add sensors

- [ ] Computational first: numbers come from tools, required fields exist, format is right.
- [ ] `llmJudge` only where code can't judge. Give it 2–3 graded examples (include a failing one).
      Use a different judge model (`HARNESS_JUDGE_MODEL`).

## Step 7 — Run, read, fix (repeat)

```bash
npm run lint:harness
npm run eval    -- --agent <job> --repeat 2
npm run analyze -- --agent <job>
```

- [ ] Read 5 traces end to end (`.runs/<runId>/trace.jsonl`).
- [ ] Fix the **top** failure cause in the harness — a tool, a sensor, or one instruction line.
- [ ] Rerun evals. Keep going until you reach your target pass rate.
- [ ] Optional: `npm run improve -- --agent <job>` for proposals. You decide what to apply.

## Step 8 — Prune and harden

- [ ] Ablate: `npm run eval -- --agent <job> --without sensor:<name>` (also `skills`, `instructions`, `planning`).
      No drop in pass rate → delete the part.
- [ ] Check flaky cases (`--repeat 3`), cost, and cache hit rate in the eval report.
- [ ] Tighten budgets so failures surface fast.

## Step 9 — Ship it

- [ ] Pick a surface: `npm run serve:http` (web app/API), `serve:mcp` (other agents), `serve:discord` (chat) — see `docs/surfaces.md`.
- [ ] Risky actions use `askFor`; the surface shows Approve/Reject (API endpoint, Discord buttons).
- [ ] Set API keys and per-run caps; turn on `HARNESS_LOG=json` or `HARNESS_OTEL=1`.
- [ ] Turn on `.github/workflows/evals.yml` (set the model variables and API key secret).

## Step 10 — Keep steering (see docs/cadence.md for the full rhythm)

- [ ] Weekly: `analyze` → `improve` → review → apply → `eval`.
- [ ] Every real failure becomes a new eval case.
- [ ] New model released: rerun evals, then try removing parts one at a time.

---

## Quick reference: symptom → fix

| Symptom in traces | Fix |
|---|---|
| Made-up numbers or facts | `groundedNumbers` / a grounding sensor; `groundedClaims` + `fillClaims` so code writes every number; better data tool |
| Same tool called again and again | Better tool output or error message; check `maxCallsPerTool` |
| Says "done" too early | A sensor for the missing part; `beforeFinish` hook; `planning: "required"` |
| Ignores a convention | One line in `instructions.md` (only after it happens twice) |
| Gets lost on long tasks | Plan tool, sub-agents, compaction, or `ralphLoop` |
| Tool errors it can't recover from | Rewrite the error to say how to fix it |
| Too slow or costly | Read-only tools in parallel, cheaper model for acting (`routing`), smaller outputs |
| Judge approves weak answers | Add failing examples to `llmJudge`, sharpen the rubric |
| Risky action happened | `askFor` or `denyPatterns` in the policy |
