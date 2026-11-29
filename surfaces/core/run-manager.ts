/**
 * Shared by every surface (HTTP, MCP, Discord, ...). A surface only translates between its
 * channel and this manager — no harness logic lives in a surface.
 *
 * - Starts runs in the background and returns the run id at once.
 * - Streams each run's events to subscribers (SSE, chat message edits).
 * - Turns "ask a human" policy decisions into pending approvals a surface can resolve
 *   (a button, an API call). Unanswered approvals are rejected after a timeout.
 * - Applies server-side caps every request must stay under.
 */
import { randomUUID } from "node:crypto";
import type { AgentConfig, ApprovalRequest, Approver, Budgets, RunResult } from "../../src/core/types.js";
import type { AgentRuntime } from "../../src/runtimes/types.js";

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
  events: Array<Record<string, unknown>>;
  pendingApprovals: PendingApproval[];
}

export type RunListener = (event: Record<string, unknown>) => void;

export interface RunManagerOptions {
  agents: Record<string, AgentConfig>;
  /** Pick the runtime for a run. `name` is what the caller asked for (or undefined). */
  runtimeFor(name?: string): AgentRuntime | Promise<AgentRuntime>;
  runsDir?: string;
  /** Hard caps every run must stay under (e.g. maxCostUsd per request). */
  caps?: Partial<Budgets>;
  /** Unanswered approvals are rejected after this long. Default 10 minutes. */
  approvalTimeoutMs?: number;
  /** Runs kept in memory for status queries. Default 500. */
  keepRuns?: number;
  /** Called for every event of every run (log/telemetry exporters). */
  onEvent?: RunListener;
}

export class RunManager {
  private runs = new Map<string, RunRecord>();
  private listeners = new Map<string, Set<RunListener>>();
  private resolvers = new Map<string, (v: { approved: boolean; note?: string }) => void>();

  constructor(private opts: RunManagerOptions) {}

  listAgents(): Array<{ name: string; description: string }> {
    return Object.values(this.opts.agents).map((a) => ({ name: a.name, description: a.description ?? "" }));
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  async start(req: { agent: string; task: string; runtime?: string; user?: string; budgets?: Partial<Budgets> }): Promise<{
    runId: string;
    done: Promise<RunResult>;
  }> {
    const agent = this.opts.agents[req.agent];
    if (!agent) throw new HttpishError(404, `Unknown agent "${req.agent}". Available: ${Object.keys(this.opts.agents).join(", ")}`);
    const runtime = await this.opts.runtimeFor(req.runtime);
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

    const done = runtime
      .run({
        agent,
        task: req.task,
        runId,
        runsDir: this.opts.runsDir,
        budgets: capBudgets(req.budgets, this.opts.caps),
        approver: this.approverFor(record),
        onEvent: (e) => this.emit(record, e),
      })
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
        record.status = result.status;
        record.result = result;
        for (const p of record.pendingApprovals) this.resolvers.get(p.approvalId)?.({ approved: false, note: "run ended" });
        this.emit(record, { type: "run_finished", status: result.status });
        this.listeners.delete(runId);
        return result;
      });

    return { runId, done };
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

/** Requests may lower budgets, never raise them above the server caps. */
export function capBudgets(requested: Partial<Budgets> = {}, caps: Partial<Budgets> = {}): Partial<Budgets> {
  const out: Partial<Budgets> = { ...requested };
  for (const [k, cap] of Object.entries(caps) as Array<[keyof Budgets, number]>) {
    const want = out[k];
    out[k] = (want === undefined ? cap : Math.min(want as number, cap)) as never;
  }
  return out;
}

export class HttpishError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function newRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${ts}-${randomUUID().slice(0, 6)}`;
}
