# One harness per product

```
harness-template              the base: core only, no product code
   │  "Use this template"
   ├─ prefire-harness         one product
   │    shared/               tools, sensors, policy, rules every Prefire agent uses
   │    domains/scouting/     one agent job
   │    domains/game-plan/    another agent job
   └─ other-product-harness
```

| Folder | Owner | Changes go… |
|---|---|---|
| `src/` | harness-template | in harness-template first, then merged into products |
| `shared/` | the product | in the product repo |
| `domains/` | the product | in the product repo |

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
5. Create the first domain: `npm run new-domain -- <job>`.
6. Delete `domains/example-stats` once you have your own domain working.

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

## When a domain is ready for users

Surfaces (web app, Discord bot, API) import the domain and call `runAgent`:

```ts
import { runAgent, providerFromEnv } from "./src/index.js";
import { domain } from "./domains/scouting/domain.js";

const result = await runAgent({ provider: providerFromEnv(), domain, task: userMessage });
```

Keep harness logic out of the surface. The surface only passes the task in and shows the result.
