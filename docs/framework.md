# The harness framework

```mermaid
flowchart TB
  A["Alignment (you)<br/>spec, design, done criteria"] --> G
  subgraph G["Guides (feedforward) — before the agent acts"]
    G1["Computational<br/>CLIs, types, init scripts"]
    G2["Inferential<br/>short rules, skills on demand"]
  end
  G --> R
  subgraph R["Runtime"]
    R1["Agent loop<br/>few tools + fixed steps"]
    R2["State and context<br/>files, git, sub-agents"]
  end
  R -->|output| S
  subgraph S["Sensors (feedback) — after the agent acts"]
    S1["Computational<br/>tests, lints, silent on pass"]
    S2["Inferential<br/>separate, tuned evaluator"]
  end
  S -->|fail: retry, capped| R
  S -->|pass| L["Steering loop (you)<br/>traces, evals, ratchet, prune"]
  L -.->|"add a rule after a real failure,<br/>remove it when the model outgrows it"| G
  L -.-> S
```

## The parts

**Alignment.** Agree on what "done" means before the agent runs. In this template: eval cases and sensors. (Anthropic "sprint contracts"; Dex Horthy: move decisions earlier.)

**Guides (feedforward).** Raise the chance the first attempt is right.
- Computational: tools with clear schemas, CLIs the model already knows, typed data.
- Inferential: short hand-written instructions; long procedures in skills loaded on demand.

**Runtime.**
- Agent loop: few focused tools; fixed code steps where the path is known (Stripe blueprints).
- State and context: files as durable memory, offload big outputs, stable prompt prefix, sub-agents to keep context small (not as personas).

**Sensors (feedback).** Catch what the guides missed.
- Computational: fast, cheap, repeatable. Run on every answer.
- Inferential: a separate model with a rubric, tuned by reading its decisions.
- Retries are capped. After the cap, a human looks.

**Steering loop.** You improve the harness.
- Trace every run. Do error analysis: read failures, group them by cause.
- Evals after every change. Watch for regressions.
- Ratchet (add after failure) and prune (remove when no longer load-bearing), one component at a time.

## Sizing the harness (O'Reilly)

| | Low context | High context |
|---|---|---|
| **Low action** | Keep it tiny: few tools, test the loop | Focus on context: reduce, offload, isolate |
| **High action** | Focus on routing, bounded tools, guardrails, handoffs | Full toolkit: compaction, memory, sub-agents, hooks |

Map your domain on both axes before adding components.

## Known limits

- A harness can't fix what the model wasn't trained to value (e.g. maintainable design). Keep humans reviewing what matters.
- Harness parts encode assumptions about what the model can't do. Re-check them when models change.
