/**
 * Harness parts shared by every runtime (native loop, Claude Agent SDK, OpenAI Agents SDK).
 * Whatever engine runs the loop, these stay the same: tool policy + approvals, timeouts,
 * offloading, loop detection, hooks, tracing, sensors, and the run folder.
 */
import { createHash } from "node:crypto";
import type {
  Approver,
  Budgets,
  AgentConfig,
  HookContext,
  ModelProvider,
  RunResult,
  RunStatus,
  ToolRecord,
  ToolResultPart,
  Usage,
} from "../core/types.js";
import { DEFAULT_BUDGETS } from "../core/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { buildSystemPrompt } from "../context/prompt.js";
import { loadSkills, loadSkillTool } from "../context/skills.js";
import { PLAN_REQUIRED_NOTE, updatePlanTool, type PlanHolder } from "../context/plan.js";
import { createRunStore, offloadIfLarge, readArtifactTool, type RunStore } from "../state/run-store.js";
import { createTracer, type Tracer } from "../observe/tracer.js";

export interface RunSetup {
  agent: AgentConfig;
  budgets: Budgets;
  store: RunStore;
  tracer: Tracer;
  planning: "off" | "optional" | "required";
  planHolder: PlanHolder;
  registry: ToolRegistry;
  system: string;
  started: number;
}

export function setupRun(opts: {
  agent: AgentConfig;
  budgets?: Partial<Budgets>;
  runsDir?: string;
  resume?: string;
  /** Pre-assign the run id (surfaces use it to return the id before the run finishes). */
  runId?: string;
  echo?: boolean;
  /** Per-run event listener (live UIs, SSE, log exporters). Runs alongside agent.hooks.onEvent. */
  onEvent?: (e: Record<string, unknown>) => void;
}): RunSetup {
  const agent = opts.agent;
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...agent.budgets, ...opts.budgets };
  const store = createRunStore(opts.runsDir, opts.resume ?? opts.runId);
  const listeners = [agent.hooks?.onEvent, opts.onEvent].filter((f): f is (e: Record<string, unknown>) => void => Boolean(f));
  const tracer = createTracer(store.runDir, {
    runId: store.runId,
    echo: opts.echo,
    onEvent: listeners.length ? (e) => listeners.forEach((l) => safe(() => l(e))) : undefined,
  });
  const planning = agent.planning ?? "off";
  const planHolder: PlanHolder = {};
  const skills = loadSkills(agent.skillsDir);
  const registry = new ToolRegistry([
    ...agent.tools,
    readArtifactTool(store, agent.modelTask !== undefined),
    ...(skills.length ? [loadSkillTool(skills)] : []),
    ...(planning !== "off" ? [updatePlanTool(planHolder, store.runDir)] : []),
  ]);
  const system = buildSystemPrompt({ agentName: agent.name, instructions: agent.instructions, skills });
  return { agent, budgets, store, tracer, planning, planHolder, registry, system, started: Date.now() };
}

/** The text the model reads for this task. */
export const taskForModel = (s: RunSetup, task: string): string => s.agent.modelTask?.(task) ?? task;

/** Text added to the first message: onStart facts and the plan-first rule. */
export async function startNotes(s: RunSetup, ctx: HookContext): Promise<string[]> {
  const notes: string[] = [];
  const facts = await s.agent.hooks?.onStart?.(ctx);
  if (facts) notes.push(`[Context]\n${facts}`);
  if (s.planning === "required") notes.push(`[Harness] ${PLAN_REQUIRED_NOTE}`);
  return notes;
}

export interface ToolExecutorDeps {
  setup: RunSetup;
  toolRecords: ToolRecord[];
  getStep(): number;
  hookCtx(): HookContext;
  approver?: Approver;
  signal?: AbortSignal;
  provider?: ModelProvider;
  runsDir?: string;
  depth?: number;
}

/**
 * Runs one tool call with every harness guard. Never throws.
 * Returns the text the model should see (may include harness notes) and the raw record.
 */
export function createToolExecutor(d: ToolExecutorDeps) {
  const { setup: s } = d;
  const inputCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();

  return async function execute(call: { id: string; name: string; input: unknown }): Promise<ToolResultPart> {
    const step = d.getStep();
    const tool = s.registry.get(call.name);
    const deny = (output: string): ToolResultPart => {
      d.toolRecords.push({ name: call.name, input: call.input, output, isError: true });
      return { type: "tool_result", id: call.id, output, isError: true };
    };

    // ---- Sprint contract: plan first ----
    if (s.planning === "required" && !s.planHolder.plan && call.name !== "update_plan") {
      return deny(`${PLAN_REQUIRED_NOTE} Then call ${call.name} again.`);
    }

    // ---- Sandbox / permissions / approvals ----
    if (tool && !tool.readOnly && s.agent.policy) {
      const decision = await s.agent.policy.check(call.name, call.input);
      if (decision.allow === false) {
        s.tracer.emit({ type: "policy_denied", step, name: call.name, reason: decision.reason });
        return deny(`Not allowed: ${decision.reason}. Choose a different action.`);
      }
      if (decision.allow === "ask") {
        const verdict = d.approver
          ? await d.approver.approve({ runId: s.store.runId, toolName: call.name, input: call.input, reason: decision.reason })
          : { approved: false, note: "no approver is configured" };
        s.tracer.emit({ type: "approval", step, name: call.name, approved: verdict.approved, reason: decision.reason });
        if (!verdict.approved) {
          return deny(`A human did not approve this action (${verdict.note ?? decision.reason}). Choose a different action or explain what you need.`);
        }
      }
    }

    const t0 = Date.now();
    const result = await s.registry.execute(
      call.name,
      call.input,
      { runId: s.store.runId, runDir: s.store.runDir, signal: d.signal, provider: d.provider, runsDir: d.runsDir, depth: d.depth ?? 0 },
      s.budgets.toolTimeoutMs,
    );
    let output = offloadIfLarge(s.store, call.name, result.output, s.budgets.maxToolOutputChars);
    const offloaded = output !== result.output;
    const isError = Boolean(result.isError);

    // ---- Loop detection ----
    const key = `${call.name}:${hash(call.input)}`;
    const sameInput = (inputCounts.get(key) ?? 0) + 1;
    inputCounts.set(key, sameInput);
    const sameTool = (toolCounts.get(call.name) ?? 0) + 1;
    toolCounts.set(call.name, sameTool);
    if (sameInput >= s.budgets.loopThreshold) {
      s.tracer.emit({ type: "loop_detected", step, name: call.name, count: sameInput, kind: "same_input" });
      output += `\n\n[Harness] You called ${call.name} with the same input ${sameInput} times. Stop and change your approach.`;
    } else if (sameTool >= s.budgets.maxCallsPerTool) {
      s.tracer.emit({ type: "loop_detected", step, name: call.name, count: sameTool, kind: "same_tool" });
      output += `\n\n[Harness] You have called ${call.name} ${sameTool} times. Step back: is there a better tool, a broader query, or enough to answer now?`;
    }

    // Keep errors in context (the model learns from them). Keep full output for sensors.
    const record: ToolRecord = { name: call.name, input: call.input, output: result.output, isError };
    d.toolRecords.push(record);
    s.tracer.emit({
      type: "tool_call",
      step,
      name: call.name,
      input: call.input,
      isError,
      latencyMs: Date.now() - t0,
      outputPreview: result.output.slice(0, 300),
      offloaded,
      timedOut: result.timedOut,
    });

    const after = await s.agent.hooks?.afterTool?.(d.hookCtx(), record);
    if (after) {
      s.tracer.emit({ type: "hook_note", step, hook: "afterTool", note: after });
      output += `\n\n${after}`;
    }
    return { type: "tool_result", id: call.id, output, isError };
  };
}

/** beforeFinish hook + plan requirement + sensors. Returns failure lines (empty = pass). */
export async function checkAnswer(
  s: RunSetup,
  opts: { task: string; answer: string; toolRecords: ToolRecord[]; step: number; hookCtx: HookContext },
): Promise<string[]> {
  const failures: string[] = [];
  const hookFeedback = await s.agent.hooks?.beforeFinish?.(opts.hookCtx, opts.answer);
  if (hookFeedback) {
    s.tracer.emit({ type: "hook_note", step: opts.step, hook: "beforeFinish", note: hookFeedback });
    failures.push(`- beforeFinish: ${hookFeedback}`);
  }
  if (s.planning === "required" && !s.planHolder.plan) {
    failures.push("- plan: You never wrote a plan. Call update_plan with steps and acceptance criteria, then answer.");
  }
  for (const sensor of s.agent.sensors) {
    const r = await sensor.check({ task: opts.task, answer: opts.answer, toolRecords: opts.toolRecords, plan: s.planHolder.plan });
    s.tracer.emit({ type: "sensor", step: opts.step, name: sensor.name, kind: sensor.kind, pass: r.pass, feedback: r.feedback });
    if (!r.pass) failures.push(`- ${sensor.name}: ${r.feedback ?? "failed"}`);
  }
  return failures;
}

export function feedbackMessage(failures: string[]): string {
  return `Your answer did not pass these checks:\n${failures.join("\n")}\nFix the problems and give the final answer again.`;
}

/**
 * Every run ends here, once. Runs onFinish when the run would complete, then writes the result.
 * A hook that throws, or returns an output that isn't JSON, is handled here because the runtimes
 * call this outside their own try/catch.
 */
export async function finishRun(
  s: RunSetup,
  r: {
    status: RunStatus;
    answer: string;
    reason?: string;
    steps: number;
    usage: Usage;
    toolRecords: ToolRecord[];
    hookCtx: HookContext;
    /** What the run's model calls cost. Undefined = not known. */
    costUsd?: number;
    /** The caller stopped the run, so it reached no limit of its own. */
    cancelled?: boolean;
  },
): Promise<RunResult> {
  const atLimit = r.status === "budget_exceeded" && !r.cancelled ? await answerAtLimit(s, r) : undefined;
  let status: RunStatus = atLimit === undefined ? r.status : "completed";
  let reason = r.reason;
  const answer = atLimit ?? r.answer;
  let counts: boolean | undefined;
  let output: unknown;
  if (status === "completed") {
    try {
      const signal = await s.agent.hooks?.onFinish?.(r.hookCtx, answer, r.toolRecords);
      output = jsonCopy(signal?.output);
      counts = signal?.counts;
    } catch (err) {
      status = "error";
      reason = err instanceof Error ? err.message : String(err);
      s.tracer.emit({ type: "error", step: r.steps, message: reason });
    }
  }
  const result: RunResult = {
    runId: s.store.runId,
    status,
    answer,
    output,
    reason,
    counts,
    steps: r.steps,
    usage: r.usage,
    costUsd: r.costUsd,
    cacheHitRate: r.usage.inputTokens ? (r.usage.cachedInputTokens ?? 0) / r.usage.inputTokens : 0,
    toolRecords: r.toolRecords,
    plan: s.planHolder.plan,
    traceFile: s.tracer.file,
    durationMs: Date.now() - s.started,
  };
  s.tracer.emit({
    type: "run_end",
    status,
    steps: r.steps,
    inputTokens: r.usage.inputTokens,
    outputTokens: r.usage.outputTokens,
    cachedInputTokens: r.usage.cachedInputTokens ?? 0,
    costUsd: r.costUsd,
    durationMs: result.durationMs,
  });
  s.store.writeResult(result);
  return result;
}

/** What onLimit gives for a run that reached a limit, when it passes the checks. */
async function answerAtLimit(s: RunSetup, r: Parameters<typeof finishRun>[1]): Promise<string | undefined> {
  if (!s.agent.hooks?.onLimit) return undefined;
  try {
    const answer = await s.agent.hooks.onLimit(r.hookCtx, r.answer, r.toolRecords);
    if (!answer?.trim()) return undefined;
    const failures = await checkAnswer(s, { task: r.hookCtx.task, answer, toolRecords: r.toolRecords, step: r.steps, hookCtx: r.hookCtx });
    return failures.length ? undefined : answer;
  } catch (err) {
    s.tracer.emit({ type: "error", step: r.steps, message: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** The output as its JSON. Throws, saying how to fix it, when JSON can't hold it or would drop a function, Map or Set. */
function jsonCopy(output: unknown): unknown {
  if (output === undefined) return undefined;
  let problem = "it has no JSON form";
  try {
    const text = JSON.stringify(output, (key, value) => {
      if (typeof value === "function" || typeof value === "symbol") throw new Error(`${key ? `"${key}"` : "it"} is a ${typeof value}`);
      if (value instanceof Map || value instanceof Set) throw new Error(`${key ? `"${key}"` : "it"} is a ${value instanceof Map ? "Map" : "Set"}`);
      return value;
    });
    if (text !== undefined) return JSON.parse(text);
  } catch (err) {
    problem = (err instanceof Error ? err.message : String(err)).split("\n")[0]!;
  }
  throw new Error(
    `onFinish returned an output that can't be written as JSON (${problem}). Return plain data: objects, arrays, ` +
      `strings, numbers, booleans and null. Turn a BigInt into a string or number, a Map into an object and a Set into an array, and remove cycles, functions and symbols.`,
  );
}

function safe(fn: () => void) {
  try {
    fn();
  } catch {
    // A broken listener must never break a run.
  }
}

function hash(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 12);
}
