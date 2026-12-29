/**
 * Runtime: OpenAI Agents SDK.
 *
 * The SDK runs the loop. This adapter adds the outer harness: agent tools wrapped with the
 * same guards as the native loop, sensors on the final answer (failures continue the same
 * conversation with feedback), budgets, and tracing to .runs/<runId>/.
 *
 * Models: OpenAI by default (OPENAI_API_KEY). The SDK can use other providers through its
 * model providers (e.g. the AI SDK adapter) — pass a model instance as `model`.
 */
import { randomUUID } from "node:crypto";
import { Agent, MaxTurnsExceededError, getDefaultOpenAIClient, run, tool } from "@openai/agents";
import type { HookContext, RunStatus, ToolRecord, Usage } from "../core/types.js";
import { callCost, openaiPricedAs } from "../providers/prices.js";
import { checkAnswer, createToolExecutor, feedbackMessage, finishRun, setupRun, startNotes, taskForModel } from "./common.js";
import type { AgentRuntime, HarnessToolBridge } from "./types.js";

/** Swap in a fake for tests. Mirrors the SDK's run(agent, input, options). */
export type OpenAIRunFn = (agent: Agent<any, any>, input: any, options: { maxTurns: number; signal?: AbortSignal }, harness: HarnessToolBridge) => Promise<{
  finalOutput?: unknown;
  history: any[];
  rawResponses: Array<{ usage?: any }>;
}>;

export interface OpenAIAgentsOptions {
  /** Model name or a model instance from another provider. Defaults to HARNESS_MODEL. */
  model?: any;
  runFn?: OpenAIRunFn;
}

/** Where the SDK sends its calls: the app's default client, or a new one that reads OPENAI_BASE_URL. */
const sdkBaseURL = () => getDefaultOpenAIClient()?.baseURL ?? (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1");

export function openaiAgentsRuntime(opts: OpenAIAgentsOptions = {}): AgentRuntime {
  const model = opts.model ?? process.env.HARNESS_MODEL;
  const runFn: OpenAIRunFn = opts.runFn ?? ((agent, input, options) => run(agent, input, options) as any);

  return {
    id: `openai-agents${typeof model === "string" ? `:${model}` : ""}`,
    async run(o) {
      if (o.resume) throw new Error("resume is supported by the native runtime only");
      if (!o.task) throw new Error("A task is required");
      const task = o.task;
      const s = setupRun({ agent: o.agent, budgets: o.budgets, runsDir: o.runsDir, runId: o.runId, echo: o.echo, onEvent: o.onEvent });
      const toolRecords: ToolRecord[] = [];
      const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
      let costUsd = o.pricing ? 0 : undefined;
      const priced = {
        id: `openai-agents:${typeof model === "string" ? model : "custom"}`,
        pricedAs: typeof model === "string" ? openaiPricedAs(model, sdkBaseURL()) : undefined,
      };
      let step = 0;
      const hookCtx = (): HookContext => ({ runId: s.store.runId, runDir: s.store.runDir, task, step, usage });
      const execute = createToolExecutor({ setup: s, toolRecords, getStep: () => step, hookCtx, approver: o.approver, signal: o.signal, runsDir: o.runsDir, depth: o.depth });

      const bridge: HarnessToolBridge = {
        toolNames: s.registry.names(),
        async callTool(name, input) {
          const r = await execute({ id: randomUUID(), name, input });
          return { output: r.output, isError: r.isError };
        },
      };
      const tools = s.registry.specs().map((spec) =>
        tool({
          name: spec.name,
          description: spec.description,
          parameters: { required: [], ...spec.inputSchema, additionalProperties: true } as any,
          strict: false,
          execute: async (input: unknown) => {
            const r = await bridge.callTool(spec.name, input);
            return r.isError ? `ERROR: ${r.output}` : r.output;
          },
        }),
      );
      const agent = new Agent({ name: o.agent.name, instructions: s.system, tools, ...(model ? { model } : {}) });

      const abort = new AbortController();
      o.signal?.addEventListener("abort", () => abort.abort(), { once: true });
      const timer = setTimeout(() => abort.abort(), s.budgets.maxWallClockMs);
      s.tracer.emit({ type: "run_start", agent: o.agent.name, provider: priced.id, task, depth: o.depth ?? 0 });

      let status: RunStatus = "error";
      let answer = "";
      let reason: string | undefined;
      let verifyRetries = 0;
      let input: any = [taskForModel(s, task), ...(await startNotes(s, hookCtx()))].join("\n\n");

      try {
        while (true) {
          const result = await runFn(agent, input, { maxTurns: Math.max(1, s.budgets.maxSteps - step), signal: abort.signal }, bridge);
          for (const r of result.rawResponses ?? []) {
            step++;
            const u = r.usage ?? {};
            const details = Array.isArray(u.inputTokensDetails) ? u.inputTokensDetails : [u.inputTokensDetails ?? {}];
            const count = (key: string): number => details.reduce((a: number, d: any) => a + (d?.[key] ?? 0), 0);
            const call = {
              inputTokens: u.inputTokens ?? 0,
              outputTokens: u.outputTokens ?? 0,
              cachedInputTokens: count("cached_tokens"),
              cacheWriteInputTokens: count("cache_write_tokens"),
            };
            usage.inputTokens += call.inputTokens;
            usage.outputTokens += call.outputTokens;
            usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + call.cachedInputTokens;
            usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + call.cacheWriteInputTokens;
            if (o.pricing) costUsd = (costUsd ?? 0) + callCost(call, priced, o.pricing);
            s.tracer.emit({
              type: "model_call",
              step,
              provider: "openai-agents",
              latencyMs: 0,
              ...call,
              stopReason: "n/a",
            });
          }

          const output = result.finalOutput ?? "";
          answer = typeof output === "string" ? output.trim() : JSON.stringify(output);
          const failures = await checkAnswer(s, { task, answer, toolRecords, step, hookCtx: hookCtx() });
          if (!failures.length) {
            status = "completed";
            break;
          }
          if (verifyRetries >= s.budgets.maxVerifyRetries) {
            status = "failed_verification";
            reason = failures.join("\n");
            break;
          }
          if (step >= s.budgets.maxSteps) {
            status = "budget_exceeded";
            reason = `max steps (${s.budgets.maxSteps})`;
            break;
          }
          verifyRetries++;
          input = [...result.history, { role: "user", content: feedbackMessage(failures) }];
        }
      } catch (err) {
        if (err instanceof MaxTurnsExceededError || abort.signal.aborted) {
          status = "budget_exceeded";
          reason = abort.signal.aborted ? `max time (${s.budgets.maxWallClockMs}ms)` : `max steps (${s.budgets.maxSteps})`;
          s.tracer.emit({ type: "budget_exceeded", step, reason });
        } else {
          status = "error";
          reason = err instanceof Error ? err.message : String(err);
          s.tracer.emit({ type: "error", step, message: reason });
        }
      } finally {
        clearTimeout(timer);
      }

      return finishRun(s, { status, answer, reason, steps: step, usage, toolRecords, hookCtx: hookCtx(), costUsd, cancelled: o.signal?.aborted });
    },
  };
}
