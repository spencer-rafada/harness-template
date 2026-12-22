# harness-template rules

Read after ship's own rules. Under 3 KB, one actionable rule per line; additions only by
reviewed PR. AGENTS.md holds the repo's own rules; read it first and don't repeat it here.

## Stack
- Node 22, TypeScript, ESM (NodeNext). Package manager: npm. Never use pnpm or yarn here.
- `npm run check` = typecheck + harness lint + vitest; CI's `check` job runs exactly that.
- This is the core template: `src/` is owned here. Product repos (e.g. prefire-harness) merge it; their `src/` must not drift.
- Interfaces live in `src/core/types.ts`; the loop in `src/core/loop.ts`. Change a type there before its callers.

## Never
- Never let a test call a model or agent SDK. Use `MockProvider`, or inject `ClaudeQueryFn` / `OpenAIRunFn` as `tests/runtimes.test.ts` does.
- Never run `npm run eval`, `improve`, `compare` or `task` without a mock provider: they spend real API money. If a ticket needs a live eval, say so and stop.
- Never import a model or agent SDK outside `src/providers/` and `src/runtimes/<sdk>.ts`.
- Never copy guard logic into a runtime adapter; put it in `src/runtimes/common.ts`.
- Never put timestamps or ids in `buildSystemPrompt`.
- Never add an `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` passthrough; app code must not inherit the agent's proxy.

## Always
- New harness behavior gets a test in `tests/` with `MockProvider`.
- Tool errors say how to fix the problem.
- A new env var goes in `.env.example` with a one-line comment and a safe default.
- Behavior a product sees changes `docs/` (playbook, runtimes, surfaces or patterns) in the same PR.
- Keep AGENTS.md under 60 lines; add a rule there only after a real failure.

## QA
- No UI. The dev server is the HTTP surface; drive it with curl on `localhost:$PORT`. Auth is off locally.
- `GET /health` and `GET /v1/agents` are free. `POST /v1/runs` calls a real model; don't, unless the ticket says so and keys are set.
