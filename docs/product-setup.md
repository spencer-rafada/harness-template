# One harness per product

```
harness-template              the base: core only, no product code
   │  "Use this template"
   ├─ prefire-harness         one product
   │    shared/               tools, sensors, policy, rules every Prefire agent uses
   │    agents/scouting/     one agent job
   │    agents/game-plan/    another agent job
   └─ other-product-harness
```

| Folder | Owner | Changes go… |
|---|---|---|
| `src/` | harness-template | in harness-template first, then merged into products |
| `shared/` | the product | in the product repo |
| `agents/` | the product | in the product repo |
| `surfaces/` | both | `surfaces/core` and the included surfaces come from harness-template; add your own surfaces in the product repo |

## Start a product

1. On GitHub, open `harness-template` → **Use this template** → create `<product>-harness`.
2. Clone it, then:
   ```bash
   npm install
   cp .env.example .env
   git remote add template https://github.com/spencer-rafada/harness-template
   ```
3. In `shared/index.ts`, set `product.name`, the shared rules, and the policy.
4. Put shared data access in `shared/tools.ts` (read-only by default).
5. Create the first agent: `npm run new-agent -- <job>`.
6. Delete `agents/example-stats` once you have your own agent working.

## Get template updates

Repos made from a template don't get later template changes on their own. Pull them in:

```bash
git fetch template
git merge template/main --allow-unrelated-histories   # first time only needs this flag
npm run check
```

Merges stay clean if you follow one rule: **don't edit `src/` in a product repo.**
If the core needs a change, make it in `harness-template`, then merge it into each product.
If a product truly needs different core behavior, add an option to the core instead of forking it.

## When an agent is ready for users

Use a ready surface (`npm run serve:http`, `serve:mcp`, `serve:discord`) — see `docs/surfaces.md`.
Or call a runtime directly from your own app:

## Calling an agent from code

Surfaces (web app, Discord bot, API) import the agent and call `runAgent`:

```ts
import { runAgent, providerFromEnv } from "./src/index.js";
import { agent } from "./agents/scouting/agent.js";

const result = await runAgent({ provider: providerFromEnv(), agent, task: userMessage });
```

Keep harness logic out of the surface. The surface only passes the task in and shows the result.
