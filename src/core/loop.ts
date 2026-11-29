/**
 * Module: agent loop.
 *
 *   guides (system prompt, skills, tools)
 *        │
 *        ▼
 *   ┌─► model call ──► tool calls? ──yes──► policy ► run ► offload ► loop check ─┐
 *   │                      │no                                                  │
 *   │                      ▼                                                    │
 *   │                 sensors pass? ──yes──► done                               │
 *   │                      │no (retries left)                                   │
 *   └──── feedback ◄───────┘                                ◄───────────────────┘
 *
 * Every stop condition is explicit: completed, failed_verification, budget_exceeded, error.
 */
import { createHash } from "node:crypto";
import type {
  Budgets,
  DomainConfig,
  Message,
  ModelProvider,
  RunResult,
  RunStatus,
  ToolCallPart,
  ToolRecord,
  ToolResultPart,
  Usage,
} from "./types.js";
import { DEFAULT_BUDGETS } from "./types.js";
import { ToolRegistry } from "../tools/registry.js";
import { buildSystemPrompt } from "../context/prompt.js";
import { loadSkills, loadSkillTool } from "../context/skills.js";
import { createRunStore, offloadIfLarge, readArtifactTool, type RunStore } from "../state/run-store.js";
import { createTracer, type Tracer } from "../observe/tracer.js";
import type { Pricing } from "../providers/index.js";

export interface RunOptions {
  provider: ModelProvider;
  domain: DomainConfig;
  task: string;
  budgets?: Partial<Budgets>;
  pricing?: Pricing;
  runsDir?: string;
  /** Print trace events to stderr. */
  echo?: boolean;
  signal?: AbortSignal;
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...opts.domain.budgets, ...opts.budgets };
  const store: RunStore = createRunStore(opts.runsDir);
  const tracer: Tracer = createTracer(store.runDir, { echo: opts.echo });
  const started = Date.now();

  const skills = loadSkills(opts.domain.skillsDir);
  const registry = new ToolRegistry([
    ...opts.domain.tools,
    readArtifactTool(store),
    ...(skills.length ? [loadSkillTool(skills)] : []),
  ]);
  const system = buildSystemPrompt({
    domainName: opts.domain.name,
    instructions: opts.domain.instructions,
    skills,
  });
  const toolSpecs = registry.specs();

  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: opts.task }] }];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const toolRecords: ToolRecord[] = [];
  const callCounts = new Map<string, number>();
  let verifyRetries = 0;
  let step = 0;
  let lastText = "";

  tracer.emit({ type: "run_start", domain: opts.domain.name, provider: opts.provider.id, task: opts.task });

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
      toolRecords,
      traceFile: tracer.file,
      durationMs: Date.now() - started,
    };
    tracer.emit({
      type: "run_end",
      status,
      steps: step,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd,
      durationMs: result.durationMs,
    });
    store.writeResult(result);
    return result;
  };

  try {
    while (true) {
      // ---- Budgets: check before every model call ----
      const over = overBudget(budgets, step, usage, started, opts.pricing);
      if (over) {
        tracer.emit({ type: "budget_exceeded", step, reason: over });
        return finish("budget_exceeded", lastText, over);
      }
      if (opts.signal?.aborted) return finish("error", lastText, "aborted");

      step++;
      const t0 = Date.now();
      const res = await opts.provider.complete({
        system,
        messages,
        tools: toolSpecs,
        maxTokens: budgets.maxTokensPerResponse,
      });
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + (res.usage.cachedInputTokens ?? 0);

      const text = res.content
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join("\n")
        .trim();
      if (text) lastText = text;
      tracer.emit({
        type: "model_call",
        step,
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
        const results: ToolResultPart[] = [];
        for (const call of calls) {
          results.push(await runToolCall(call));
        }
        messages.push({ role: "user", content: results });
        continue;
      }

      if (res.stopReason === "max_tokens") {
        messages.push({
          role: "user",
          content: [{ type: "text", text: "Your reply was cut off. Give a shorter final answer." }],
        });
        continue;
      }

      // ---- No tool calls: this is a final answer. Run sensors. ----
      const failures: string[] = [];
      for (const sensor of opts.domain.sensors) {
        const r = await sensor.check({ task: opts.task, answer: text, toolRecords });
        tracer.emit({ type: "sensor", step, name: sensor.name, kind: sensor.kind, pass: r.pass, feedback: r.feedback });
        if (!r.pass) failures.push(`- ${sensor.name}: ${r.feedback ?? "failed"}`);
      }
      if (!failures.length) return finish("completed", text);

      if (verifyRetries >= budgets.maxVerifyRetries) {
        return finish("failed_verification", text, failures.join("\n"));
      }
      verifyRetries++;
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `Your answer did not pass these checks:\n${failures.join("\n")}\nFix the problems and give the final answer again.`,
          },
        ],
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    tracer.emit({ type: "error", step, message });
    return finish("error", lastText, message);
  }

  async function runToolCall(call: ToolCallPart): Promise<ToolResultPart> {
    const tool = registry.get(call.name);

    // ---- Sandbox / permissions ----
    if (tool && !tool.readOnly && opts.domain.policy) {
      const decision = await opts.domain.policy.check(call.name, call.input);
      if (!decision.allow) {
        tracer.emit({ type: "policy_denied", step, name: call.name, reason: decision.reason });
        const output = `Not allowed: ${decision.reason}. Choose a different action.`;
        toolRecords.push({ name: call.name, input: call.input, output, isError: true });
        return { type: "tool_result", id: call.id, output, isError: true };
      }
    }

    const t0 = Date.now();
    const result = await registry.execute(call.name, call.input, {
      runId: store.runId,
      runDir: store.runDir,
      signal: opts.signal,
    });
    let output = offloadIfLarge(store, call.name, result.output, budgets.maxToolOutputChars);
    const offloaded = output !== result.output;
    const isError = Boolean(result.isError);

    // ---- Loop detection: same tool + same input, again and again ----
    const key = `${call.name}:${hash(call.input)}`;
    const count = (callCounts.get(key) ?? 0) + 1;
    callCounts.set(key, count);
    if (count >= budgets.loopThreshold) {
      tracer.emit({ type: "loop_detected", step, name: call.name, count });
      output += `\n\n[Harness] You called ${call.name} with the same input ${count} times. Stop and change your approach.`;
    }

    // Keep errors in context (the model learns from them). Keep full output for sensors.
    toolRecords.push({ name: call.name, input: call.input, output: result.output, isError });
    tracer.emit({
      type: "tool_call",
      step,
      name: call.name,
      input: call.input,
      isError,
      latencyMs: Date.now() - t0,
      outputPreview: result.output.slice(0, 300),
      offloaded,
    });
    return { type: "tool_result", id: call.id, output, isError };
  }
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

function cost(u: Usage, pricing?: Pricing): number | undefined {
  if (!pricing) return undefined;
  return (u.inputTokens * pricing.inputPerMTok + u.outputTokens * pricing.outputPerMTok) / 1_000_000;
}

function hash(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 12);
}
