/**
 * Surface: HTTP API (Hono — runs on Node, Bun, Deno, Cloudflare, Vercel).
 *
 *   GET  /health
 *   GET  /v1/agents                                  list agents
 *   POST /v1/runs        {agent, task, runtime?, wait?, budgets?, weeklyBudget?}
 *        wait=true  → 200 with the result (short tasks)
 *        wait=false → 202 {runId, links} (default; use events/status)
 *   GET  /v1/runs/:runId                             status, pending approvals, result
 *   GET  /v1/runs/:runId/events                      live events (Server-Sent Events)
 *   POST /v1/runs/:runId/approvals/:approvalId       {approved, note?}
 *   GET  /v1/weekly-budget?key=&cap=&timeZone=         questions used and left this week
 *
 * Auth: `Authorization: Bearer <key>`, keys from HARNESS_API_KEYS (comma list).
 * Callers are identified by a SHA-256 hash of the full key.
 * Limits: concurrent runs per key, requests per minute per key, max task length.
 */
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { WeeklyBudget } from "../../src/state/weekly-budget.js";
import { HttpishError, type RunManager } from "../core/run-manager.js";

export interface HttpOptions {
  /** Allowed API keys. Empty = no auth (only allowed when allowNoAuth is true). */
  apiKeys: string[];
  allowNoAuth?: boolean;
  maxConcurrentRunsPerKey?: number;
  maxRequestsPerMinutePerKey?: number;
  maxTaskChars?: number;
}

const StartRun = z.object({
  agent: z.string().min(1),
  task: z.string().min(1),
  runtime: z.string().optional(),
  wait: z.boolean().optional(),
  budgets: z
    .object({
      maxSteps: z.number().int().positive().optional(),
      maxCostUsd: z.number().positive().optional(),
      maxWallClockMs: z.number().int().positive().optional(),
    })
    .optional(),
  weeklyBudget: WeeklyBudget.optional(),
});

/** The same three values as query strings. */
const ReadWeeklyBudget = WeeklyBudget.extend({ cap: z.string().regex(/^\d+$/, "cap must be a whole number, 0 or more").transform(Number).pipe(WeeklyBudget.shape.cap) });

const Approve = z.object({ approved: z.boolean(), note: z.string().max(500).optional() });

type Env = { Variables: { caller: string } };

export function createHttpApp(manager: RunManager, opts: HttpOptions) {
  const app = new Hono<Env>();
  const active = new Map<string, number>();
  const hits = new Map<string, number[]>();
  const maxTask = opts.maxTaskChars ?? 20_000;

  /**
   * Synchronous on purpose: nothing can run between the check and the hold.
   * Returns undefined at the limit, else a function to call once that gives the place back.
   */
  const holdPlace = (caller: string): (() => void) | undefined => {
    const held = active.get(caller) ?? 0;
    if (held >= (opts.maxConcurrentRunsPerKey ?? 3)) return undefined;
    active.set(caller, held + 1);
    return () => {
      const rest = active.get(caller)! - 1;
      if (rest) active.set(caller, rest);
      else active.delete(caller);
    };
  };

  app.get("/health", (c) => c.json({ ok: true }));

  // ---- Auth + rate limit ----
  app.use("/v1/*", async (c, next) => {
    let caller = "anonymous";
    if (opts.apiKeys.length) {
      const key = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (!key || !opts.apiKeys.includes(key)) return c.json({ error: "Missing or invalid API key" }, 401);
      caller = `key:${createHash("sha256").update(key).digest("hex")}`;
    } else if (!opts.allowNoAuth) {
      return c.json({ error: "Server has no API keys configured (set HARNESS_API_KEYS)" }, 503);
    }
    const now = Date.now();
    const recent = (hits.get(caller) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= (opts.maxRequestsPerMinutePerKey ?? 60)) return c.json({ error: "Rate limit exceeded" }, 429);
    recent.push(now);
    hits.set(caller, recent);
    c.set("caller", caller);
    await next();
  });

  app.get("/v1/agents", (c) => c.json({ agents: manager.listAgents() }));

  app.post("/v1/runs", async (c) => {
    const parsed = StartRun.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "Invalid body", issues: parsed.error.issues }, 400);
    const body = parsed.data;
    if (body.task.length > maxTask) return c.json({ error: `Task is longer than ${maxTask} characters` }, 413);

    const caller = c.get("caller");
    const release = holdPlace(caller);
    if (!release) return c.json({ error: "Too many runs in progress for this key. Wait for one to finish." }, 429);

    try {
      const { runId, done } = await manager
        .start({ agent: body.agent, task: body.task, runtime: body.runtime, user: caller, budgets: body.budgets, weeklyBudget: body.weeklyBudget })
        .catch((err) => {
          release();
          throw err;
        });
      done.then(release, release);

      if (body.wait) {
        await done;
        return c.json(publicResult(runId, manager), 200);
      }
      return c.json(
        { runId, status: "running", links: { self: `/v1/runs/${runId}`, events: `/v1/runs/${runId}/events` } },
        202,
      );
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/v1/weekly-budget", (c) => {
    const parsed = ReadWeeklyBudget.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "Invalid query. Pass key, cap and timeZone.", issues: parsed.error.issues }, 400);
    try {
      return c.json(manager.weeklyCount(parsed.data));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/v1/runs/:runId", (c) => {
    const record = manager.get(c.req.param("runId"));
    if (!record || record.user !== c.get("caller")) return c.json({ error: "Unknown run" }, 404);
    return c.json(publicResult(record.runId, manager));
  });

  app.get("/v1/runs/:runId/events", (c) => {
    const record = manager.get(c.req.param("runId"));
    if (!record || record.user !== c.get("caller")) return c.json({ error: "Unknown run" }, 404);
    return streamSSE(c, async (stream) => {
      let unsubscribe = () => {};
      // Writes are queued so events arrive in order and the last one is flushed before closing.
      let writes = Promise.resolve();
      const finished = new Promise<void>((resolve) => {
        unsubscribe = manager.subscribe(record.runId, (e) => {
          writes = writes.then(() => stream.writeSSE({ event: String(e.type ?? "event"), data: JSON.stringify(e) }));
          if (e.type === "run_finished") resolve();
        });
        if (record.status !== "running") resolve();
      });
      stream.onAbort(() => unsubscribe());
      await finished;
      unsubscribe();
      await writes;
    });
  });

  app.post("/v1/runs/:runId/approvals/:approvalId", async (c) => {
    const record = manager.get(c.req.param("runId"));
    if (!record || record.user !== c.get("caller")) return c.json({ error: "Unknown run" }, 404);
    const parsed = Approve.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "Body must be {approved: boolean, note?: string}" }, 400);
    try {
      manager.resolveApproval(record.runId, c.req.param("approvalId"), parsed.data.approved, parsed.data.note);
      return c.json({ ok: true });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  return app;
}

function publicResult(runId: string, manager: RunManager) {
  const r = manager.get(runId)!;
  return {
    runId,
    agent: r.agent,
    runtime: r.runtime,
    status: r.status,
    startedAt: r.startedAt,
    pendingApprovals: r.pendingApprovals,
    result: r.result && {
      answer: r.result.answer,
      output: r.result.output,
      status: r.result.status,
      reason: r.result.reason,
      steps: r.result.steps,
      usage: r.result.usage,
      costUsd: r.result.costUsd,
      cacheHitRate: r.result.cacheHitRate,
      durationMs: r.result.durationMs,
      weeklyBudget: r.weeklyBudget,
    },
  };
}

function errorResponse(c: Context, err: unknown) {
  if (err instanceof HttpishError) return c.json({ error: err.message, ...err.details }, err.status as 400);
  return c.json({ error: "Internal error" }, 500);
}
