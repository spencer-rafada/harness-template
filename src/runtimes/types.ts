/**
 * A runtime is the engine that runs the agent loop: it calls the model, runs tools, and
 * decides when a turn ends. The harness parts (tools, policy, sensors, hooks, tracing,
 * evals) stay the same whichever runtime you pick — so you can compare runtimes on the
 * same eval cases and keep the one that scores best.
 */
import type { Approver, Budgets, AgentConfig, RunResult } from "../core/types.js";
import type { Pricing } from "../providers/index.js";

export interface RuntimeRunOptions {
  agent: AgentConfig;
  task?: string;
  budgets?: Partial<Budgets>;
  pricing?: Pricing;
  runsDir?: string;
  echo?: boolean;
  signal?: AbortSignal;
  approver?: Approver;
  /** Continue an earlier run. Supported by the native runtime. */
  resume?: string;
  /** Pre-assign the run id, so a surface can return it before the run ends. */
  runId?: string;
  /** Live events for this run (SSE, chat updates, log exporters). */
  onEvent?: (e: Record<string, unknown>) => void;
  depth?: number;
}

export interface AgentRuntime {
  /** e.g. "native:anthropic:claude-sonnet-5-5", "claude-agent-sdk", "openai-agents:gpt-x" */
  readonly id: string;
  run(opts: RuntimeRunOptions): Promise<RunResult>;
}

/** Lets tests (and custom wrappers) call harness tools the way an SDK would. */
export interface HarnessToolBridge {
  callTool(name: string, input: unknown): Promise<{ output: string; isError: boolean }>;
  toolNames: string[];
}
