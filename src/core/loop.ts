/**
 * Module: agent loop — the NATIVE runtime (model-agnostic, ReAct).
 * Other runtimes (Claude Agent SDK, OpenAI Agents SDK) live in src/runtimes/ and share the
 * same harness parts from src/runtimes/common.ts.
 *
 *   guides (system prompt, skills, tools, onStart facts)
 *        │
 *        ▼
 *   ┌─► budgets ► warnings ► beforeModel hook ► compaction ► model call (stops at the time limit)
 *   │                                                           │
 *   │        tool calls? ──yes──► plan gate ► policy/approval ► run (timeout)
 *   │            │no                 ► offload ► loop checks ► afterTool hook ──┐
 *   │            ▼                                                              │
 *   │      beforeFinish hook + sensors pass? ──yes──► onFinish hook ► done      │
 *   │            │no (retries left)                                             │
 *   └──── feedback ◄─────────────────────────────────────────── ◄───────────────┘
 *
 * Every stop condition is explicit: completed, failed_verification, budget_exceeded, error.
 */
import type {
  Approver,
  Budgets,
  AgentConfig,
  CompletionResponse,
  HookContext,
  Message,
  ModelProvider,
  RunResult,
  RunStatus,
  TextPart,
  ToolCallPart,
  ToolRecord,
  Usage,
} from "./types.js";
import { compactMessages } from "../context/compact.js";
import { checkAnswer, createToolExecutor, feedbackMessage, finishRun, setupRun, startNotes, taskForModel } from "../runtimes/common.js";
import type { Pricing } from "../providers/index.js";
import { callCost } from "../providers/prices.js";

export interface RunOptions {
  provider: ModelProvider;
  agent: AgentConfig;
  /** The task. Optional when resuming. */
  task?: string;
  budgets?: Partial<Budgets>;
  pricing?: Pricing;
  runsDir?: string;
  /** Print trace events to stderr. */
  echo?: boolean;
  signal?: AbortSignal;
  /** Asks a human when a policy returns { allow: "ask" }. Without one, those calls are denied. */
  approver?: Approver;
  /**
   * Model routing ("reasoning sandwich", LangChain): a stronger/slower model for planning —
   * the first step and the step right after a failed check. `provider` handles the rest.
   */
  routing?: { plan?: ModelProvider };
  /** Continue an earlier run (same run folder) with a fresh budget. */
  resume?: string;
  /** Sub-agent depth. Set by subagentTool. */
  depth?: number;
  /** Pre-assign the run id (surfaces). */
  runId?: string;
  /** Live events for this run. */
  onEvent?: (e: Record<string, unknown>) => void;
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const s = setupRun({ agent: opts.agent, budgets: opts.budgets, runsDir: opts.runsDir, resume: opts.resume, runId: opts.runId, echo: opts.echo, onEvent: opts.onEvent });
  const { budgets, store, tracer, registry, system, planHolder } = s;

  // ---- Restore or start ----
  const saved = opts.resume ? store.loadState() : undefined;
  if (opts.resume && !saved) throw new Error(`No saved state for run ${opts.resume}`);
  const task = saved?.task ?? opts.task;
  if (!task) throw new Error("A task is required");
  planHolder.plan = saved?.plan;
  const toolSpecs = registry.specs();

  let messages: Message[] = saved?.messages ?? [];
  /** What the model reads of the task. */
  let shown = saved?.modelTask ?? task;
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
  /** The sum of each finished call's cost. Undefined without prices. */
  let costUsd = opts.pricing ? 0 : undefined;
  const toolRecords: ToolRecord[] = saved?.toolRecords ?? [];
  /** How many records are from finished tool steps. A step that throws adds records whose results never reach `messages`; those aren't saved. */
  let answered = toolRecords.length;
  let verifyRetries = saved?.verifyRetries ?? 0;
  let step = 0;
  let lastText = "";
  let lastInputTokens = 0;
  let warned = false;
  let rethink = false;

  const hookCtx = (): HookContext => ({ runId: store.runId, runDir: store.runDir, task, step, usage });
  const executeTool = createToolExecutor({
    setup: s,
    toolRecords,
    getStep: () => step,
    hookCtx,
    approver: opts.approver,
    signal: opts.signal,
    provider: opts.provider,
    runsDir: opts.runsDir,
    depth: opts.depth,
  });
  const finish = (status: RunStatus, answer: string, reason?: string) =>
    finishRun(s, { status, answer, reason, steps: step, usage, toolRecords, hookCtx: hookCtx(), costUsd, cancelled: opts.signal?.aborted });
  const save = () => store.saveState({ agent: opts.agent.name, task, ...(shown === task ? {} : { modelTask: shown }), messages, toolRecords: toolRecords.slice(0, answered), plan: planHolder.plan, verifyRetries });

  const overLimit = (reason: string) => {
    tracer.emit({ type: "budget_exceeded", step, reason });
    return finish("budget_exceeded", lastText, reason);
  };
  const aborted = () => finish("error", lastText, "aborted");

  tracer.emit({ type: "run_start", agent: opts.agent.name, provider: opts.provider.id, task, resumed: Boolean(saved), depth: opts.depth ?? 0 });

  try {
    if (!saved) {
      const notes = await startNotes(s, hookCtx());
      shown = taskForModel(s, task);
      messages.push({ role: "user", content: [{ type: "text", text: shown }, ...notes.map((text) => ({ type: "text" as const, text }))] });
    } else {
      shown = taskForModel(s, task);
      showModelTask(messages, saved.modelTask ?? task, shown);
      addNote(messages, "[Harness] This run was resumed. Check your plan and the work so far, then continue.");
    }

    while (true) {
      // ---- Budgets ----
      const over = overBudget(budgets, step, usage, s.started, costUsd);
      if (over) return overLimit(over);
      if (opts.signal?.aborted) return aborted();

      // ---- Early warning: switch from exploring to verifying ----
      if (!warned) {
        const reason = nearBudget(budgets, step, s.started) ?? nearSpend(budgets, usage, costUsd);
        if (reason) {
          warned = true;
          tracer.emit({ type: "budget_warning", step, reason });
          addNote(messages, `[Harness] ${reason}. Stop exploring. Verify what you have and give the final answer soon.`);
        }
      }

      // ---- beforeModel hook ----
      const note = await opts.agent.hooks?.beforeModel?.(hookCtx());
      if (note) {
        tracer.emit({ type: "hook_note", step, hook: "beforeModel", note });
        addNote(messages, note);
      }

      // ---- Compaction ----
      if (budgets.compactAtInputTokens > 0 && lastInputTokens >= budgets.compactAtInputTokens) {
        const compacted = await compactMessages({ messages, provider: opts.provider, keepRecent: budgets.compactKeepRecent, store });
        if (compacted) {
          messages = compacted.messages;
          tracer.emit({ type: "compacted", step, summarizedMessages: compacted.summarized, transcript: compacted.transcriptPath });
        }
        lastInputTokens = 0;
      }

      // ---- Model call (with routing) ----
      // The hook and compaction take time, so check again: don't start a call that is already out of time.
      const late = overBudget(budgets, step, usage, s.started, costUsd);
      if (late || opts.signal?.aborted) {
        save();
        return late ? overLimit(late) : aborted();
      }
      step++;
      const provider = (step === 1 || rethink) && opts.routing?.plan ? opts.routing.plan : opts.provider;
      rethink = false;
      const t0 = Date.now();
      const res = await callUntil(
        (signal) => provider.complete({ system, messages, tools: toolSpecs, maxTokens: budgets.maxTokensPerResponse, signal }),
        s.started + budgets.maxWallClockMs - t0,
        opts.signal,
      );
      if (res === "max time" || res === "aborted") {
        tracer.emit({ type: "model_call", step, provider: provider.id, latencyMs: Date.now() - t0, cutOff: true });
        save(); // the first call has no saved state yet, and resume needs one
        return res === "max time" ? overLimit(maxTime(budgets)) : aborted();
      }
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + (res.usage.cachedInputTokens ?? 0);
      usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + (res.usage.cacheWriteInputTokens ?? 0);
      if (opts.pricing) costUsd = (costUsd ?? 0) + callCost(res.usage, provider, opts.pricing);
      lastInputTokens = res.usage.inputTokens;

      const text = res.content
        .filter((p): p is TextPart => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) lastText = text;
      tracer.emit({
        type: "model_call",
        step,
        provider: provider.id,
        latencyMs: Date.now() - t0,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cachedInputTokens: res.usage.cachedInputTokens,
        cacheWriteInputTokens: res.usage.cacheWriteInputTokens,
        stopReason: res.stopReason,
        text: text.slice(0, 500) || undefined,
      });

      // Append-only history (also good for caching).
      messages.push({ role: "assistant", content: res.content });
      const calls = res.content.filter((p): p is ToolCallPart => p.type === "tool_call");

      // ---- Tool calls (read-only ones run in parallel) ----
      if (calls.length) {
        const allReadOnly = calls.every((c) => registry.get(c.name)?.readOnly);
        const results = allReadOnly ? await Promise.all(calls.map(executeTool)) : await sequential(calls, executeTool);
        messages.push({ role: "user", content: results });
        answered = toolRecords.length;
        save();
        continue;
      }

      if (res.stopReason === "max_tokens") {
        messages.push({ role: "user", content: [{ type: "text", text: "Your reply was cut off. Give a shorter final answer." }] });
        continue;
      }

      // ---- Final answer: hooks + sensors ----
      const failures = await checkAnswer(s, { task, answer: text, toolRecords, step, hookCtx: hookCtx() });
      if (!failures.length) return finish("completed", text);
      if (verifyRetries >= budgets.maxVerifyRetries) return finish("failed_verification", text, failures.join("\n"));
      verifyRetries++;
      rethink = true;
      messages.push({ role: "user", content: [{ type: "text", text: feedbackMessage(failures) }] });
      save();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    tracer.emit({ type: "error", step, message });
    save();
    return finish("error", lastText, message);
  }
}

/** setTimeout fires at once when its delay is above this. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Runs one model call until it answers, `ms` pass, or the caller aborts. On either stop it aborts
 * the call's signal and returns why, without waiting for a call that ignores the signal.
 */
async function callUntil(
  call: (signal: AbortSignal) => Promise<CompletionResponse>,
  ms: number,
  caller?: AbortSignal,
): Promise<CompletionResponse | "max time" | "aborted"> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onCallerAbort = () => {};
  const stopped = new Promise<"max time" | "aborted">((resolve) => {
    // Resolve before aborting, so the reason wins over the error the abort makes the call throw.
    const stop = (why: "max time" | "aborted") => {
      resolve(why);
      controller.abort();
    };
    const wait = (left: number) => {
      timer = setTimeout(() => (left > LONGEST_TIMER_MS ? wait(left - LONGEST_TIMER_MS) : stop("max time")), Math.min(left, LONGEST_TIMER_MS));
    };
    if (!Number.isNaN(ms)) wait(ms); // NaN: the limit was set to undefined, which overBudget reads as no limit
    onCallerAbort = () => stop("aborted");
    caller?.addEventListener("abort", onCallerAbort, { once: true });
  });
  try {
    return await Promise.race([call(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", onCallerAbort);
  }
}

/** The first message opens with what the model was shown of the task when it was saved. A resumed run shows it what the agent chooses now. */
function showModelTask(messages: Message[], was: string, shown: string) {
  const first = messages[0]?.content[0];
  if (first?.type === "text" && first.text.startsWith(was)) first.text = shown + first.text.slice(was.length);
}

/** Notes go on the last user message (it is always a user message before a model call). */
function addNote(messages: Message[], text: string) {
  const last = messages.at(-1);
  if (last?.role === "user") last.content.push({ type: "text", text });
  else messages.push({ role: "user", content: [{ type: "text", text }] });
}

async function sequential<T, R>(items: T[], fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) out.push(await fn(item));
  return out;
}

const maxTime = (b: Budgets) => `max time (${b.maxWallClockMs}ms)`;

function overBudget(b: Budgets, step: number, u: Usage, started: number, costUsd?: number): string | undefined {
  if (step >= b.maxSteps) return `max steps (${b.maxSteps})`;
  if (u.inputTokens >= b.maxInputTokens) return `max input tokens (${b.maxInputTokens})`;
  if (u.outputTokens >= b.maxOutputTokens) return `max output tokens (${b.maxOutputTokens})`;
  if (Date.now() - started >= b.maxWallClockMs) return maxTime(b);
  if (b.maxCostUsd !== undefined && costUsd !== undefined && costUsd >= b.maxCostUsd) return `max cost ($${b.maxCostUsd})`;
  return undefined;
}

function nearBudget(b: Budgets, step: number, started: number): string | undefined {
  const f = b.warnAtFraction;
  if (!(f > 0)) return undefined;
  if (step >= Math.floor(b.maxSteps * f) && step > 0) return `You have used ${step} of ${b.maxSteps} steps`;
  const elapsed = Date.now() - started;
  if (elapsed >= b.maxWallClockMs * f) return `You have used ${Math.round((elapsed / b.maxWallClockMs) * 100)}% of your time`;
  return undefined;
}

function nearSpend(b: Budgets, u: Usage, costUsd?: number): string | undefined {
  const f = b.warnAtSpendFraction;
  if (!(f > 0)) return undefined;
  const used = (part: number, whole: number, of: string) => (part >= whole * f ? `You have used ${Math.round((part / whole) * 100)}% of your ${of}` : undefined);
  const cost = b.maxCostUsd && costUsd !== undefined ? used(costUsd, b.maxCostUsd, "cost limit") : undefined;
  return cost ?? (u.inputTokens > 0 ? used(u.inputTokens, b.maxInputTokens, "input tokens") : undefined);
}
