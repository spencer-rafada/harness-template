# New agent checklist

Work top to bottom. Each step should work end to end before the next.

Before the first agent in a product: set up `shared/` (see `docs/product-setup.md`).
For every later agent: reuse `shared/` first; add agent tools only for what is unique to this job.

## Stage 1 — Core
- [ ] **Task spec.** Write 5–20 real tasks in `evals/cases.json`, with checks. Include edge cases (no data, ambiguous ask).
- [ ] If a person has marked the right counts, check against them with `countsMatchMarks` (`docs/playbook.md`, Step 2).
- [ ] **Size it.** Place the agent on the action × context grid (`docs/framework.md`).
- [ ] **Tools.** Start with 2–5. Each has a clear name, description, example input, and zod schema.
- [ ] Tool errors say how to fix the problem.
- [ ] Tool outputs are compact JSON and include sample size / source where relevant.
- [ ] Mark read-only tools `readOnly: true`.
- [ ] **Sandbox.** Policy denies destructive actions. Credentials are scoped and read-only where possible.
- [ ] **Budgets.** Set `maxSteps`, `maxVerifyRetries` (1–2), and a cost cap if prices are set.

## Stage 2 — Context
- [ ] `instructions.md` is short and hand-written. Every line traces to a real need.
- [ ] Long procedures are skills (`skills/<name>/SKILL.md`), not instructions.
- [ ] Data has a dictionary (tables, columns, agent terms) the agent can read.
- [ ] Nothing changing (dates, ids) is in the system prompt.

## Stage 3 — Quality
- [ ] At least one computational sensor for the agent's main risk (e.g. `groundedNumbers`).
- [ ] Inferential sensor only where code can't judge; judge model differs from the generator.
- [ ] Run `npm run eval` and read 5 traces end to end.
- [ ] For each failure: fix the guide or sensor that would have prevented it, then rerun evals.
- [ ] Add every new real-world failure as an eval case.

## Stage 4 — Scale (only when needed)
- [ ] Fixed steps around the agent for known paths.
- [ ] Sub-agents for research-heavy subtasks (return short, cited answers).
- [ ] Surfaces (web, Discord, MCP) call `runAgent` — no harness logic in the surface.

## Ongoing
- [ ] On a new model: rerun evals, try removing one harness part at a time.
- [ ] Keep `instructions.md` and skills in sync; delete rules that no longer fire.
