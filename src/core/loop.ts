/**
 * Module: agent loop.
 *
 *   guides (system prompt, skills, tools, onStart facts)
 *        │
 *        ▼
 *   ┌─► budgets ► warnings ► beforeModel hook ► compaction ► model call
 *   │                                                           │
 *   │        tool calls? ──yes──► plan gate ► policy/approval ► run (timeout)
 *   │            │no                 ► offload ► loop checks ► afterTool hook ──┐
 *   │            ▼                                                              │
 *   │      beforeFinish hook + sensors pass? ──yes──► done                      │
 *   │            │no (retries left)                                             │
 *   └──── feedback ◄─────────────────────────────────────────── ◄───────────────┘
 *
 * Every stop condition is explicit: completed, failed_verification, budget_exceeded, error.
 */
import { createHash } from "node:crypto";
import type {
  Approver,
  Budgets,
  DomainConfig,
  HookContext,
  Message,
  ModelProvider,
  RunResult,
  RunStatus,
  TextPart,
  ToolCallPart,
  ToolRecord,
  ToolResultPart,
  Usage,
} from "./types.js";
import { DEFAULT_BUDGETS } from "./types.js";
import { ToolRegistry } from "../tools/registry.js";
import { buildSystemPrompt } from "../context/prompt.js";
import { loadSkills, loadSkillTool } from "../context/skills.js";
import { PLAN_REQUIRED_NOTE, updatePlanTool, type PlanHolder } from "../context/plan.js";
import { compactMessages } from "../context/compact.js";
import { createRunStore, offloadIfLarge, readArtifactTool, type RunStore } from "../state/run-store.js";
import { createTracer, type Tracer } from "../observe/tracer.js";
import type { Pricing } from "../providers/index.js";

export interface RunOptions {
  provider: ModelProvider;
  domain: DomainConfig;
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
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const domain = opts.domain;
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...domain.budgets, ...opts.budgets };
  const store: RunStore = createRunStore(opts.runsDir, opts.resume);
  const tracer: Tracer = createTracer(store.runDir, { echo: opts.echo, onEvent: domain.hooks?.onEvent });
  const started = Date.now();
  const planning = domain.planning ?? "off";

  // ---- Restore or start ----
  const saved = opts.resume ? store.loadState() : undefined;
  if (opts.resume && !saved) throw new Error(`No saved state for run ${opts.resume}`);
  const task = saved?.task ?? opts.task;
  if (!task) throw new Error("A task is required");

  const planHolder: PlanHolder = { plan: saved?.plan };
  const skills = loadSkills(domain.skillsDir);
  const registry = new ToolRegistry([
    ...domain.tools,
    readArtifactTool(store),
    ...(skills.length ? [loadSkillTool(skills)] : []),
    ...(planning !== "off" ? [updatePlanTool(planHolder, store.runDir)] : []),
  ]);
  const system = buildSystemPrompt({ domainName: domain.name, instructions: domain.instructions, skills });
  const toolSpecs = registry.specs();

  let messages: Message[] = saved?.messages ?? [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const toolRecords: ToolRecord[] = [];
  const inputCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();
  let verifyRetries = saved?.verifyRetries ?? 0;
  let step = 0;
  let lastText = "";
  let lastInputTokens = 0;
  let warned = false;
  let rethink = false;

  const hookCtx = (): HookContext => ({ runId: store.runId, runDir: store.runDir, task, step, usage });

  tracer.emit({
    type: "run_start",
    domain: domain.name,
    provider: opts.provider.id,
    task,
    resumed: Boolean(saved),
    depth: opts.depth ?? 0,
  });

  const finish = (status: RunStatus, answer: string, reason?: string): RunResult => {
    const costUsd = cost(usage, opts.pricing);
    const result: RunResult = {
      runId: store.runId,
      status,
      answer,
      reason,
      steps: step,
      usage,
      costUsd,
      cacheHitRate: usage.inputTokens ? (usage.cachedInputTokens ?? 0) / usage.inputTokens : 0,
      toolRecords,
      plan: planHolder.plan,
      traceFile: tracer.file,
      durationMs: Date.now() - started,
    };
    tracer.emit({
      type: "run_end",
      status,
      steps: step,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      costUsd,
      durationMs: result.durationMs,
    });
    store.writeResult(result);
    return result;
  };

  try {
    if (!saved) {
      const facts = await domain.hooks?.onStart?.(hookCtx());
      const first: TextPart[] = [{ type: "text", text: task }];
      if (facts) first.push({ type: "text", text: `[Context]\n${facts}` });
      if (planning === "required") first.push({ type: "text", text: `[Harness] ${PLAN_REQUIRED_NOTE}` });
      messages.push({ role: "user", content: first });
    } else {
      addNote(messages, "[Harness] This run was resumed. Check your plan and the work so far, then continue.");
    }

    while (true) {
      // ---- Budgets ----
      const over = overBudget(budgets, step, usage, started, opts.pricing);
      if (over) {
        tracer.emit({ type: "budget_exceeded", step, reason: over });
        return finish("budget_exceeded", lastText, over);
      }
      if (opts.signal?.aborted) return finish("error", lastText, "aborted");

      // ---- Early warning: switch from exploring to verifying ----
      if (!warned && budgets.warnAtFraction > 0) {
        const reason = nearBudget(budgets, step, started);
        if (reason) {
          warned = true;
          tracer.emit({ type: "budget_warning", step, reason });
          addNote(messages, `[Harness] ${reason}. Stop exploring. Verify what you have and give the final answer soon.`);
        }
      }

      // ---- beforeModel hook ----
      const note = await domain.hooks?.beforeModel?.(hookCtx());
      if (note) {
        tracer.emit({ type: "hook_note", step, hook: "beforeModel", note });
        addNote(messages, note);
      }

      // ---- Compaction ----
      if (budgets.compactAtInputTokens > 0 && lastInputTokens >= budgets.compactAtInputTokens) {
        const compacted = await compactMessages({
          messages,
          provider: opts.provider,
          keepRecent: budgets.compactKeepRecent,
          store,
        });
        if (compacted) {
          messages = compacted.messages;
          tracer.emit({ type: "compacted", step, summarizedMessages: compacted.summarized, transcript: compacted.transcriptPath });
        }
        lastInputTokens = 0;
      }

      // ---- Model call (with routing) ----
      step++;
      const provider = (step === 1 || rethink) && opts.routing?.plan ? opts.routing.plan : opts.provider;
      rethink = false;
      const t0 = Date.now();
      const res = await provider.complete({ system, messages, tools: toolSpecs, maxTokens: budgets.maxTokensPerResponse });
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + (res.usage.cachedInputTokens ?? 0);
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
        stopReason: res.stopReason,
        text: text.slice(0, 500) || undefined,
      });

      // Append-only history (also good for caching).
      messages.push({ role: "assistant", content: res.content });
      const calls = res.content.filter((p): p is ToolCallPart => p.type === "tool_call");

      // ---- Tool calls ----
      if (calls.length) {
        const allReadOnly = calls.every((c) => registry.get(c.name)?.readOnly);
        const results = allReadOnly
          ? await Promise.all(calls.map((c) => runToolCall(c)))
          : await sequential(calls, runToolCall);
        messages.push({ role: "user", content: results });
        save();
        continue;
      }

      if (res.stopReason === "max_tokens") {
        messages.push({ role: "user", content: [{ type: "text", text: "Your reply was cut off. Give a shorter final answer." }] });
        continue;
      }

      // ---- Final answer: beforeFinish hook + sensors ----
      const failures: string[] = [];
      const hookFeedback = await domain.hooks?.beforeFinish?.(hookCtx(), text);
      if (hookFeedback) {
        tracer.emit({ type: "hook_note", step, hook: "beforeFinish", note: hookFeedback });
        failures.push(`- beforeFinish: ${hookFeedback}`);
      }
      if (planning === "required" && !planHolder.plan) {
        failures.push("- plan: You never wrote a plan. Call update_plan with steps and acceptance criteria, then answer.");
      }
      for (const sensor of domain.sensors) {
        const r = await sensor.check({ task, answer: text, toolRecords, plan: planHolder.plan });
        tracer.emit({ type: "sensor", step, name: sensor.name, kind: sensor.kind, pass: r.pass, feedback: r.feedback });
        if (!r.pass) failures.push(`- ${sensor.name}: ${r.feedback ?? "failed"}`);
      }
      if (!failures.length) return finish("completed", text);

      if (verifyRetries >= budgets.maxVerifyRetries) {
        return finish("failed_verification", text, failures.join("\n"));
      }
      verifyRetries++;
      rethink = true;
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `Your answer did not pass these checks:\n${failures.join("\n")}\nFix the problems and give the final answer again.`,
          },
        ],
      });
      save();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    tracer.emit({ type: "error", step, message });
    save();
    return finish("error", lastText, message);
  }

  function save() {
    store.saveState({ domain: domain.name, task: task!, messages, plan: planHolder.plan, verifyRetries });
  }

  async function runToolCall(call: ToolCallPart): Promise<ToolResultPart> {
    const tool = registry.get(call.name);
    const deny = (output: string): ToolResultPart => {
      toolRecords.push({ name: call.name, input: call.input, output, isError: true });
      return { type: "tool_result", id: call.id, output, isError: true };
    };

    // ---- Sprint contract: plan first ----
    if (planning === "required" && !planHolder.plan && call.name !== "update_plan") {
      return deny(`${PLAN_REQUIRED_NOTE} Then call ${call.name} again.`);
    }

    // ---- Sandbox / permissions / approvals ----
    if (tool && !tool.readOnly && domain.policy) {
      const decision = await domain.policy.check(call.name, call.input);
      if (decision.allow === false) {
        tracer.emit({ type: "policy_denied", step, name: call.name, reason: decision.reason });
        return deny(`Not allowed: ${decision.reason}. Choose a different action.`);
      }
      if (decision.allow === "ask") {
        const verdict = opts.approver
          ? await opts.approver.approve({ runId: store.runId, toolName: call.name, input: call.input, reason: decision.reason })
          : { approved: false, note: "no approver is configured" };
        tracer.emit({ type: "approval", step, name: call.name, approved: verdict.approved, reason: decision.reason });
        if (!verdict.approved) {
          return deny(`A human did not approve this action (${verdict.note ?? decision.reason}). Choose a different action or explain what you need.`);
        }
      }
    }

    const t0 = Date.now();
    const result = await registry.execute(
      call.name,
      call.input,
      {
        runId: store.runId,
        runDir: store.runDir,
        signal: opts.signal,
        provider: opts.provider,
        runsDir: opts.runsDir,
        depth: opts.depth ?? 0,
      },
      budgets.toolTimeoutMs,
    );
    let output = offloadIfLarge(store, call.name, result.output, budgets.maxToolOutputChars);
    const offloaded = output !== result.output;
    const isError = Boolean(result.isError);

    // ---- Loop detection ----
    const key = `${call.name}:${hash(call.input)}`;
    const sameInput = (inputCounts.get(key) ?? 0) + 1;
    inputCounts.set(key, sameInput);
    const sameTool = (toolCounts.get(call.name) ?? 0) + 1;
    toolCounts.set(call.name, sameTool);
    if (sameInput >= budgets.loopThreshold) {
      tracer.emit({ type: "loop_detected", step, name: call.name, count: sameInput, kind: "same_input" });
      output += `\n\n[Harness] You called ${call.name} with the same input ${sameInput} times. Stop and change your approach.`;
    } else if (sameTool >= budgets.maxCallsPerTool) {
      tracer.emit({ type: "loop_detected", step, name: call.name, count: sameTool, kind: "same_tool" });
      output += `\n\n[Harness] You have called ${call.name} ${sameTool} times. Step back: is there a better tool, a broader query, or enough to answer now?`;
    }

    // Keep errors in context (the model learns from them). Keep full output for sensors.
    const record: ToolRecord = { name: call.name, input: call.input, output: result.output, isError };
    toolRecords.push(record);
    tracer.emit({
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

    const after = await domain.hooks?.afterTool?.(hookCtx(), record);
    if (after) {
      tracer.emit({ type: "hook_note", step, hook: "afterTool", note: after });
      output += `\n\n${after}`;
    }
    return { type: "tool_result", id: call.id, output, isError };
  }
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

function overBudget(b: Budgets, step: number, u: Usage, started: number, pricing?: Pricing): string | undefined {
  if (step >= b.maxSteps) return `max steps (${b.maxSteps})`;
  if (u.inputTokens >= b.maxInputTokens) return `max input tokens (${b.maxInputTokens})`;
  if (u.outputTokens >= b.maxOutputTokens) return `max output tokens (${b.maxOutputTokens})`;
  if (Date.now() - started >= b.maxWallClockMs) return `max time (${b.maxWallClockMs}ms)`;
  const c = cost(u, pricing);
  if (b.maxCostUsd !== undefined && c !== undefined && c >= b.maxCostUsd) return `max cost ($${b.maxCostUsd})`;
  return undefined;
}

function nearBudget(b: Budgets, step: number, started: number): string | undefined {
  const f = b.warnAtFraction;
  if (step >= Math.floor(b.maxSteps * f) && step > 0) return `You have used ${step} of ${b.maxSteps} steps`;
  const elapsed = Date.now() - started;
  if (elapsed >= b.maxWallClockMs * f) return `You have used ${Math.round((elapsed / b.maxWallClockMs) * 100)}% of your time`;
  return undefined;
}

function cost(u: Usage, pricing?: Pricing): number | undefined {
  if (!pricing) return undefined;
  return (u.inputTokens * pricing.inputPerMTok + u.outputTokens * pricing.outputPerMTok) / 1_000_000;
}

function hash(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 12);
}
