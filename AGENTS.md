# AGENTS.md

Baseline for domain-specific agent harnesses. TypeScript, Node 22, ESM.

## Commands
- `npm run check` — typecheck + tests. Run before every commit.
- `npm run agent -- --domain <name> "<task>"` — one run.
- `npm run eval -- --domain <name>` — run eval cases.
- `npm run new-domain -- <name>` — scaffold from `domains/_template`.

## Map
- Interfaces: `src/core/types.ts`. The loop: `src/core/loop.ts`.
- Domain-specific code lives only in `domains/<name>/`. Keep `src/` domain-free.
- Docs: `docs/framework.md` (why), `docs/new-domain-checklist.md` (how).

## Rules
- `src/` must not import from a provider SDK outside `src/providers/`.
- Imports use `.js` extensions (NodeNext).
- Tool errors must say how to fix the problem.
- Keep the system prompt stable: no timestamps or ids in `buildSystemPrompt`.
- New loop behavior needs a test in `tests/loop.test.ts` using `MockProvider`.
- Keep this file under 60 lines. Add a rule only after a real failure.
