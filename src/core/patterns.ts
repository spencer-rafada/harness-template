/**
 * Loop patterns built on top of runAgent.
 *
 * - ReAct (reason → act → observe): this is runAgent itself. Native tool calling is ReAct —
 *   the model reasons, calls a tool, sees the result, and repeats.
 * - Ralph loop: run the agent again and again in a FRESH context until an external "done"
 *   check passes. State lives in files, not in the conversation. Good for long jobs that
 *   would overflow one context, or when agents stop too early.
 * - Pipeline (Stripe blueprints): fixed code steps + agent steps in a set order.
 *   Use code where the path is known; use the agent only where judgment is needed.
 */
import type { DomainConfig, ModelProvider, RunResult } from "./types.js";
import { runAgent, type RunOptions } from "./loop.js";
import type { AgentRuntime } from "../runtimes/types.js";

// ---------- Ralph loop ----------

export interface RalphOptions extends Omit<RunOptions, "task" | "resume" | "provider"> {
  /** Native loop provider. Give this OR runtime. */
  provider?: ModelProvider;
  /** Any runtime (Claude Agent SDK, OpenAI Agents...). */
  runtime?: AgentRuntime;
  /** The same goal is given to every iteration. */
  task: string;
  /** External completion check: tests pass, file exists, criteria met. Code, not the model. */
  isDone(last: RunResult, iteration: number): Promise<boolean> | boolean;
  maxIterations: number;
  /** Text carried to the next iteration (e.g. read a progress file). Defaults to the last answer. */
  handoff?(last: RunResult): Promise<string> | string;
}

export interface RalphResult {
  done: boolean;
  iterations: RunResult[];
}

export async function ralphLoop(opts: RalphOptions): Promise<RalphResult> {
  const iterations: RunResult[] = [];
  let carry = "";
  for (let i = 1; i <= opts.maxIterations; i++) {
    const task = carry
      ? `${opts.task}\n\n[Previous iteration ${i - 1} handoff]\n${carry}\n\nContinue from here. Do not redo finished work.`
      : opts.task;
    const result = opts.runtime
      ? await opts.runtime.run({ ...opts, task })
      : await runAgent({ ...opts, provider: opts.provider!, task });
    iterations.push(result);
    if (await opts.isDone(result, i)) return { done: true, iterations };
    carry = opts.handoff ? await opts.handoff(result) : `Status: ${result.status}\n${result.answer}\n${result.reason ?? ""}`;
  }
  return { done: false, iterations };
}

// ---------- Pipeline (blueprints) ----------

export type PipelineState = Record<string, unknown>;

export type PipelineStep =
  | {
      kind: "code";
      name: string;
      run(state: PipelineState): Promise<PipelineState | void> | PipelineState | void;
    }
  | {
      kind: "agent";
      name: string;
      domain: DomainConfig;
      task(state: PipelineState): string;
      /** Store the agent's answer under this key. Default: the step name. */
      output?: string;
    }
  | {
      kind: "check";
      name: string;
      /** Return a problem description to fail, or nothing to pass. */
      run(state: PipelineState): Promise<string | void> | string | void;
      /** On failure, jump back to this step (an agent "fix" step) — at most `maxRetries` times. */
      retryFrom?: string;
      maxRetries?: number;
    };

export interface PipelineResult {
  ok: boolean;
  state: PipelineState;
  failedAt?: string;
  problem?: string;
  runs: RunResult[];
}

export async function pipeline(opts: {
  steps: PipelineStep[];
  /** Native loop provider. Give this OR runtime. */
  provider?: ModelProvider;
  runtime?: AgentRuntime;
  initial?: PipelineState;
  runOptions?: Partial<RunOptions>;
}): Promise<PipelineResult> {
  const state: PipelineState = { ...opts.initial };
  const runs: RunResult[] = [];
  const retries = new Map<string, number>();
  let i = 0;
  while (i < opts.steps.length) {
    const step = opts.steps[i]!;
    if (step.kind === "code") {
      Object.assign(state, (await step.run(state)) ?? {});
    } else if (step.kind === "agent") {
      const result = opts.runtime
        ? await opts.runtime.run({ ...opts.runOptions, domain: step.domain, task: step.task(state) })
        : await runAgent({ ...opts.runOptions, provider: opts.provider!, domain: step.domain, task: step.task(state) });
      runs.push(result);
      state[step.output ?? step.name] = result.answer;
      if (result.status !== "completed") {
        return { ok: false, state, failedAt: step.name, problem: result.reason ?? result.status, runs };
      }
    } else {
      const problem = await step.run(state);
      if (problem) {
        const used = retries.get(step.name) ?? 0;
        const target = step.retryFrom ? opts.steps.findIndex((s) => s.name === step.retryFrom) : -1;
        if (target >= 0 && used < (step.maxRetries ?? 1)) {
          retries.set(step.name, used + 1);
          state.lastProblem = problem;
          i = target;
          continue;
        }
        return { ok: false, state, failedAt: step.name, problem, runs };
      }
    }
    i++;
  }
  return { ok: true, state, runs };
}
