# AGENTS.md

Baseline for agent harnesses: one repo per product, one folder per domain (agent job).
TypeScript, Node 22, ESM.

## Commands
- `npm run check` — typecheck + harness lint + tests. Run before every commit.
- `npm run agent -- --domain <name> "<task>"` — one run (`--resume <runId>` to continue).
- `npm run eval -- --domain <name> [--repeat N] [--without sensor:x]` — eval cases.
- `npm run analyze` / `npm run improve -- --domain <name>` — error analysis, harness proposals.
- `npm run new-domain -- <name>` — scaffold from `domains/_template`.

## Map
- `src/` — core harness, owned by harness-template. Interfaces: `src/core/types.ts`. Loop: `src/core/loop.ts`.
- `shared/` — this product's tools, sensors, policy, and rules used by every domain.
- `domains/<name>/` — one agent job: instructions, tools, sensors, skills, evals.
- Docs: `docs/playbook.md` (start here), `docs/framework.md` (why), `docs/runtimes.md` (engines), `docs/patterns.md` (loop patterns), `docs/new-domain-checklist.md` (how), `docs/product-setup.md` (products).

## Rules
- In a product repo, do not edit `src/`. Change the core in harness-template, then merge.
- Code used by 2+ domains goes in `shared/`; otherwise keep it in the domain.
- `src/` and `shared/` must not import from `domains/`.
- `src/` must not import a model or agent SDK outside `src/providers/` and `src/runtimes/<sdk>.ts`.
- Runtimes share guards through `src/runtimes/common.ts`; don't copy guard logic into an adapter.
- Imports use `.js` extensions (NodeNext).
- Tool errors must say how to fix the problem.
- Keep the system prompt stable: no timestamps or ids in `buildSystemPrompt`.
- New harness behavior needs a test in `tests/` using `MockProvider` (no API keys in tests).
- Keep this file under 60 lines. Add a rule only after a real failure.
