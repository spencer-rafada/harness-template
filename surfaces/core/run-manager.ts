/**
 * Shared by every surface (HTTP, MCP, Discord, ...). A surface only translates between its
 * channel and this manager — no harness logic lives in a surface.
 *
 * - Starts runs in the background and returns the run id at once.
 * - Streams each run's events to subscribers (SSE, chat message edits).
 * - Turns "ask a human" policy decisions into pending approvals a surface can resolve
 *   (a button, an API call). Unanswered approvals are rejected after a timeout.
 * - Gives each run the lowest cost, step and time limit set by its agent, its request and the server.
 * - Refuses a run whose cost cap its runtime can't enforce.
 * - Refuses a run over its weekly budget, and counts the ones that end with an answer.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_BUDGETS, type AgentConfig, type ApprovalRequest, type Approver, type Budgets, type RunResult } from "../../src/core/types.js";
import type { Pricing } from "../../src/providers/index.js";
import { costCapProblem } from "../../src/runtimes/index.js";
import type { AgentRuntime } from "../../src/runtimes/types.js";
import { startRunCleanup } from "../../src/state/run-cleanup.js";
import { newRunId } from "../../src/state/run-store.js";
import { WeeklyBudgetStore, type Admission, type WeeklyBudget, type WeeklyCount } from "../../src/state/weekly-budget.js";

export interface PendingApproval {
  approvalId: string;
  toolName: string;
  input: unknown;
  reason: string;
  requestedAt: string;
}

export interface RunRecord {
  runId: string;
  agent: string;
  task: string;
  user?: string;
  runtime: string;
  status: "running" | RunResult["status"];
  startedAt: string;
  result?: RunResult;
  /** Set when a run with a weekly budget ends: the counts for the week it was admitted in. */
  weeklyBudget?: WeeklyCount;
  events: Array<Record<string, unknown>>;
  pendingApprovals: PendingApproval[];
}

export type RunListener = (event: Record<string, unknown>) => void;

export interface RunManagerOptions {
  agents: Record<string, AgentConfig>;
  /** Pick the runtime for a run. `name` is what the caller asked for (or undefined). */
  runtimeFor(name?: string): AgentRuntime | Promise<AgentRuntime>;
  runsDir?: string;
  /** The server's limits for every run (e.g. maxCostUsd). They can lower a run's limits, never raise them. */
  caps?: Partial<Budgets>;
  /** Model prices, passed to every run. The native runtime needs them for `costUsd` and `maxCostUsd`. */
  pricing?: Pricing;
  /** Ceiling for the cap in a request's weekly budget. Unset = the request's cap applies as is. */
  maxQuestionsPerWeek?: number;
  /** Clock for the weekly budget and the cleanup of run folders (tests). */
  now?: () => Date;
  /** Unanswered approvals are rejected after this long. Default 10 minutes. */
  approvalTimeoutMs?: number;
  /** Runs kept in memory for status queries. Default 500. */
  keepRuns?: number;
  /** Called for every event of every run (log/telemetry exporters). */
  onEvent?: RunListener;
}

type Place = Extract<Admission, { ok: true }>;

export class RunManager {
  private runs = new Map<string, RunRecord>();
  private listeners = new Map<string, Set<RunListener>>();
  private resolvers = new Map<string, (v: { approved: boolean; note?: string }) => void>();
  private weekly: WeeklyBudgetStore;

  constructor(private opts: RunManagerOptions) {
    this.weekly = new WeeklyBudgetStore(opts.runsDir);
  }

  listAgents(): Array<{ name: string; description: string }> {
    return Object.values(this.opts.agents).map((a) => ({ name: a.name, description: a.description ?? "" }));
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  /** Deletes run folders older than `days` now and every 24 hours, but none of a run that hasn't ended. Unset = never. Returns a stop function. */
  startCleanup(days: number | undefined): () => void {
    return startRunCleanup({
      runsDir: this.opts.runsDir ?? ".runs",
      days,
      // Includes runs waiting for an approval.
      going: () => [...this.runs.values()].filter((r) => r.status === "running"),
      now: () => this.now(),
    });
  }

  async start(req: {
    agent: string;
    task: string;
    runtime?: string;
    user?: string;
    budgets?: Partial<Budgets>;
    weeklyBudget?: WeeklyBudget;
  }): Promise<{ runId: string; done: Promise<RunResult> }> {
    const agent = this.opts.agents[req.agent];
    if (!agent) throw new HttpishError(404, `Unknown agent "${req.agent}". Available: ${Object.keys(this.opts.agents).join(", ")}`);
    const runtime = await this.opts.runtimeFor(req.runtime);
    const budgets = capBudgets(req.budgets, this.opts.caps, agent.budgets);
    // Before `admit`, so a refused request holds no place in the weekly budget.
    this.checkCostCap(runtime, budgets.maxCostUsd);
    const place = req.weeklyBudget && this.admit(req.weeklyBudget);
    const runId = newRunId();
    const record: RunRecord = {
      runId,
      agent: agent.name,
      task: req.task,
      user: req.user,
      runtime: runtime.id,
      status: "running",
      startedAt: new Date().toISOString(),
      events: [],
      pendingApprovals: [],
    };
    this.runs.set(runId, record);
    this.prune();

    // The async wrapper turns a runtime that throws synchronously into a rejection.
    const done = (async () =>
      runtime.run({
        agent,
        task: req.task,
        runId,
        runsDir: this.opts.runsDir,
        budgets,
        pricing: this.opts.pricing,
        approver: this.approverFor(record),
        onEvent: (e) => this.emit(record, e),
      }))()
      .catch((err): RunResult => {
        const message = err instanceof Error ? err.message : String(err);
        this.emit(record, { type: "error", message });
        return {
          runId,
          status: "error",
          answer: "",
          reason: message,
          steps: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          cacheHitRate: 0,
          toolRecords: [],
          traceFile: "",
          durationMs: 0,
        };
      })
      .then((result) => {
        // First, so whoever sees the run finished also sees it counted.
        if (place) this.settle(record, place, result);
        record.status = result.status;
        record.result = result;
        for (const p of record.pendingApprovals) this.resolvers.get(p.approvalId)?.({ approved: false, note: "run ended" });
        this.emit(record, { type: "run_finished", status: result.status });
        this.listeners.delete(runId);
        return result;
      });

    return { runId, done };
  }

  /** This week's counts for a budget key. Throws 503 when they can't be read. */
  weeklyCount(budget: WeeklyBudget): WeeklyCount {
    return this.readable(() => this.weekly.read(this.capWeekly(budget), this.now()));
  }

  private checkCostCap(runtime: AgentRuntime, maxCostUsd: number | undefined) {
    const problem = maxCostUsd === undefined ? undefined : costCapProblem(runtime.id, this.opts.pricing);
    if (problem) throw new HttpishError(400, `Can't enforce this run's cost cap (maxCostUsd: ${maxCostUsd}). ${problem}`);
  }

  /** Holds a place in the weekly budget, or throws the refusal. */
  private admit(budget: WeeklyBudget): Place {
    const capped = this.capWeekly(budget);
    const a = this.readable(() => this.weekly.admit(capped, this.now()));
    if (a.ok) return a;
    const message =
      a.reason === "used_up"
        ? `The weekly cap of ${capped.cap} is used up. It resets Monday at 00:00 (${capped.timeZone}).`
        : `Questions still running hold what is left of the weekly cap of ${capped.cap}. Wait for one to finish, then try again.`;
    throw new HttpishError(429, message, { code: `weekly_budget_${a.reason}`, weeklyBudget: a.count });
  }

  /** Counts the run if it completed with an answer. A failed save must not fail the run. */
  private settle(record: RunRecord, place: Place, result: RunResult) {
    try {
      record.weeklyBudget = place.settle(result.status === "completed" && result.counts !== false && result.answer.trim() !== "");
    } catch (err) {
      // Callers read the events, and a file-system error names the server's folders.
      console.error(`[weekly-budget] could not update the count for run ${record.runId}:`, err);
      this.emit(record, { type: "error", message: "Could not update the weekly count. The server's error log has the cause." });
    }
  }

  private capWeekly(b: WeeklyBudget): WeeklyBudget {
    return { ...b, cap: Math.min(b.cap, this.opts.maxQuestionsPerWeek ?? Infinity) };
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private readable<T>(read: () => T): T {
    try {
      return read();
    } catch (err) {
      throw new HttpishError(503, err instanceof Error ? err.message : String(err));
    }
  }

  /** Replays past events, then streams new ones. Returns an unsubscribe function. */
  subscribe(runId: string, listener: RunListener): () => void {
    const record = this.runs.get(runId);
    if (!record) throw new HttpishError(404, `Unknown run ${runId}`);
    for (const e of record.events) listener(e);
    if (record.status !== "running") return () => {};
    const set = this.listeners.get(runId) ?? new Set();
    set.add(listener);
    this.listeners.set(runId, set);
    return () => set.delete(listener);
  }

  resolveApproval(runId: string, approvalId: string, approved: boolean, note?: string): void {
    const record = this.runs.get(runId);
    const pending = record?.pendingApprovals.find((p) => p.approvalId === approvalId);
    const resolve = this.resolvers.get(approvalId);
    if (!record || !pending || !resolve) throw new HttpishError(404, "No pending approval with that id");
    resolve({ approved, note });
  }

  private approverFor(record: RunRecord): Approver {
    return {
      approve: (req: ApprovalRequest) =>
        new Promise((resolve) => {
          const approvalId = randomUUID();
          const pending: PendingApproval = {
            approvalId,
            toolName: req.toolName,
            input: req.input,
            reason: req.reason,
            requestedAt: new Date().toISOString(),
          };
          const timer = setTimeout(
            () => finish({ approved: false, note: "no answer before the approval timeout" }),
            this.opts.approvalTimeoutMs ?? 10 * 60_000,
          );
          const finish = (v: { approved: boolean; note?: string }) => {
            clearTimeout(timer);
            this.resolvers.delete(approvalId);
            record.pendingApprovals = record.pendingApprovals.filter((p) => p.approvalId !== approvalId);
            this.emit(record, { type: "approval_resolved", approvalId, approved: v.approved, note: v.note });
            resolve(v);
          };
          this.resolvers.set(approvalId, finish);
          record.pendingApprovals.push(pending);
          this.emit(record, { type: "approval_requested", ...pending });
        }),
    };
  }

  private emit(record: RunRecord, event: Record<string, unknown>) {
    const e = { runId: record.runId, ...event };
    record.events.push(e);
    try {
      this.opts.onEvent?.(e);
    } catch {
      // exporters must not break runs
    }
    for (const l of this.listeners.get(record.runId) ?? []) {
      try {
        l(e);
      } catch {
        // a broken subscriber must not break the run
      }
    }
  }

  private prune() {
    const keep = this.opts.keepRuns ?? 500;
    if (this.runs.size <= keep) return;
    for (const [id, r] of this.runs) {
      if (this.runs.size <= keep) break;
      if (r.status !== "running") this.runs.delete(id);
    }
  }
}

/**
 * The budgets to start a run with. Cost, steps, time and any other key in `caps` get the lowest value
 * set by the agent, the request and the server. When only the server sets one, the default counts too,
 * so a cap never raises it. 0 counts as the lowest value, also for a budget where 0 means off.
 * The rest of the request's budgets pass through.
 * A limit nobody sets is left out: the runtime would let an `undefined` replace the agent's or the default.
 */
export function capBudgets(requested: Partial<Budgets> = {}, caps: Partial<Budgets> = {}, agent: Partial<Budgets> = {}): Partial<Budgets> {
  const out: Partial<Budgets> = { ...requested };
  const keys = new Set(["maxCostUsd", "maxSteps", "maxWallClockMs", ...Object.keys(caps)] as Array<keyof Budgets>);
  for (const key of keys) {
    const own = lowest(requested[key], agent[key]);
    const cap = caps[key];
    const limit = cap === undefined ? own : lowest(own ?? DEFAULT_BUDGETS[key], cap);
    if (limit === undefined) delete out[key];
    else out[key] = limit;
  }
  return out;
}

function lowest(...values: Array<number | undefined>): number | undefined {
  const set = values.filter((v) => v !== undefined);
  return set.length ? Math.min(...set) : undefined;
}

export class HttpishError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Extra fields for the response body, next to `error`. */
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
