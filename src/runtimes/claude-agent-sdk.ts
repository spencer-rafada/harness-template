/**
 * Runtime: Claude Agent SDK (Claude Code's loop, tools, and context management as a library).
 *
 * The SDK runs the loop. This adapter adds the outer harness:
 * - Agent tools are exposed through an in-process MCP server, wrapped with the same guards
 *   as the native loop (policy + approvals, timeouts, offloading, loop detection, afterTool hook).
 * - Built-in Claude Code tools (Read, Bash, WebSearch, ...) are OFF unless you list them in
 *   `builtinTools`; when on, your policy and approver still decide through canUseTool.
 * - Sensors run on the final answer; failures resume the same SDK session with feedback.
 * - Everything is traced to .runs/<runId>/ so evals, analyze, and improve work unchanged.
 *
 * Claude models only. Needs ANTHROPIC_API_KEY (or another auth method the SDK supports).
 */
import { randomUUID } from "node:crypto";
import { createSdkMcpServer, LEGACY_TOOL_NAME_ALIASES, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { HookContext, RunStatus, ToolRecord, Usage } from "../core/types.js";
import { checkAnswer, createToolExecutor, feedbackMessage, finishRun, setupRun, startNotes, taskForModel } from "./common.js";
import type { AgentRuntime, HarnessToolBridge } from "./types.js";

const SERVER = "harness";

/** Swap in a fake for tests. Receives the SDK params plus a bridge to the harness tools. */
export type ClaudeQueryFn = (params: Parameters<typeof query>[0], harness: HarnessToolBridge) => AsyncIterable<any>;

export interface ClaudeAgentSdkOptions {
  /** Claude model id. Defaults to HARNESS_MODEL, then the SDK default. */
  model?: string;
  /** Built-in Claude Code tools to enable, e.g. ["Read", "Grep", "WebSearch"]. Default: none. */
  builtinTools?: string[];
  /** Use Claude Code's system prompt and append the agent prompt. Default: agent prompt only. */
  useClaudeCodePrompt?: boolean;
  /** Working directory for built-in file tools. */
  cwd?: string;
  queryFn?: ClaudeQueryFn;
}

export function claudeAgentSdkRuntime(opts: ClaudeAgentSdkOptions = {}): AgentRuntime {
  const model = opts.model ?? process.env.HARNESS_MODEL;
  const queryFn: ClaudeQueryFn = opts.queryFn ?? ((params) => query(params));

  return {
    id: `claude-agent-sdk${model ? `:${model}` : ""}`,
    async run(o) {
      if (o.resume) throw new Error("resume is supported by the native runtime only");
      if (!o.task) throw new Error("A task is required");
      const task = o.task;
      const s = setupRun({ agent: o.agent, budgets: o.budgets, runsDir: o.runsDir, runId: o.runId, echo: o.echo, onEvent: o.onEvent });
      const toolRecords: ToolRecord[] = [];
      const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
      let step = 0;
      let costUsd = 0;
      const hookCtx = (): HookContext => ({ runId: s.store.runId, runDir: s.store.runDir, task, step, usage });
      const execute = createToolExecutor({ setup: s, toolRecords, getStep: () => step, hookCtx, approver: o.approver, signal: o.signal, runsDir: o.runsDir, depth: o.depth });

      const names = s.registry.names();
      const harnessToolNames = names.map((n) => `mcp__${SERVER}__${n}`);
      // Deny by default, like the native registry: only harness tools and the listed built-ins may run.
      // Old built-in names (e.g. "Task") reach canUseTool under their current name ("Agent").
      const builtins = (opts.builtinTools ?? []).map((n) => LEGACY_TOOL_NAME_ALIASES[n] ?? n);
      const permitted = new Set([...harnessToolNames, ...builtins]);
      const bridge: HarnessToolBridge = {
        toolNames: names,
        async callTool(name, input) {
          const r = await execute({ id: randomUUID(), name, input });
          return { output: r.output, isError: r.isError };
        },
      };
      const server = createSdkMcpServer({
        name: SERVER,
        version: "1.0.0",
        tools: names.map((name) => {
          const t = s.registry.get(name)!;
          const shape = zodShape(t.input, name);
          return tool(name, t.description, shape, async (args: unknown) => {
            const r = await bridge.callTool(name, args);
            return { content: [{ type: "text" as const, text: r.output }], isError: r.isError };
          });
        }),
      });

      const abort = new AbortController();
      o.signal?.addEventListener("abort", () => abort.abort(), { once: true });
      const timer = setTimeout(() => abort.abort(), s.budgets.maxWallClockMs);

      s.tracer.emit({ type: "run_start", agent: o.agent.name, provider: `claude-agent-sdk:${model ?? "default"}`, task, depth: o.depth ?? 0 });

      let status: RunStatus = "error";
      let answer = "";
      let reason: string | undefined;
      let sessionId: string | undefined;
      let verifyRetries = 0;
      let prompt = [taskForModel(s, task), ...(await startNotes(s, hookCtx()))].join("\n\n");

      try {
        while (true) {
          const params: Parameters<typeof query>[0] = {
            prompt,
            options: {
              ...(model ? { model } : {}),
              systemPrompt: opts.useClaudeCodePrompt ? { type: "preset", preset: "claude_code", append: s.system } : s.system,
              mcpServers: { [SERVER]: server },
              tools: opts.builtinTools ?? [],
              // Harness tools skip canUseTool (the SDK warns about this); the tool executor applies the
              // policy instead. Routing them through canUseTool too would ask for approval twice.
              allowedTools: harnessToolNames,
              settingSources: [],
              // A claude.ai login otherwise loads every org connector into each run. Not strictMcpConfig:
              // Claude Code exits at startup with that flag when a managed-mcp.json is deployed.
              settings: { disableClaudeAiConnectors: true },
              // Every non-harness call must reach canUseTool. In "auto" mode (the SDK's default where
              // available) a classifier can approve a call first and skip the policy and the allowlist.
              permissionMode: "default",
              maxTurns: Math.max(1, s.budgets.maxSteps - step),
              ...(s.budgets.maxCostUsd !== undefined ? { maxBudgetUsd: Math.max(0.01, s.budgets.maxCostUsd - costUsd) } : {}),
              abortController: abort,
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
              ...(sessionId ? { resume: sessionId } : {}),
              // Built-in tools go through the same policy and approver as agent tools. Anything else is denied.
              canUseTool: async (toolName: string, input: Record<string, unknown>) => {
                if (!permitted.has(toolName)) {
                  s.tracer.emit({ type: "policy_denied", step, name: toolName, reason: "not a harness tool" });
                  return { behavior: "deny" as const, message: `${toolName} is not available to this agent. Use the tools you were given.` };
                }
                const decision = s.agent.policy ? await s.agent.policy.check(toolName, input) : { allow: true as const };
                if (decision.allow === true) return { behavior: "allow" as const, updatedInput: input };
                if (decision.allow === "ask" && o.approver) {
                  const v = await o.approver.approve({ runId: s.store.runId, toolName, input, reason: decision.reason });
                  s.tracer.emit({ type: "approval", step, name: toolName, approved: v.approved, reason: decision.reason });
                  if (v.approved) return { behavior: "allow" as const, updatedInput: input };
                }
                const why = "reason" in decision ? decision.reason : "not allowed";
                s.tracer.emit({ type: "policy_denied", step, name: toolName, reason: why });
                return { behavior: "deny" as const, message: `Not allowed: ${why}. Choose a different action.` };
              },
            },
          };

          let resultMsg: any;
          for await (const msg of queryFn(params, bridge)) {
            if (msg.type === "assistant") {
              step++;
              const u = msg.message?.usage ?? {};
              const text = (msg.message?.content ?? [])
                .filter((b: any) => b.type === "text")
                .map((b: any) => b.text)
                .join("\n")
                .trim();
              s.tracer.emit({
                type: "model_call",
                step,
                provider: `claude-agent-sdk:${model ?? "default"}`,
                latencyMs: 0,
                inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
                outputTokens: u.output_tokens ?? 0,
                cachedInputTokens: u.cache_read_input_tokens ?? 0,
                cacheWriteInputTokens: u.cache_creation_input_tokens ?? 0,
                stopReason: msg.message?.stop_reason ?? "unknown",
                text: text.slice(0, 500) || undefined,
              });
            } else if (msg.type === "system" && msg.subtype === "compact_boundary") {
              s.tracer.emit({ type: "compacted", step, summarizedMessages: 0, transcript: "(managed by the Claude Agent SDK)" });
            } else if (msg.type === "result") {
              resultMsg = msg;
            }
          }
          if (!resultMsg) throw new Error("The Claude Agent SDK ended without a result");

          sessionId = resultMsg.session_id ?? sessionId;
          costUsd += resultMsg.total_cost_usd ?? 0;
          const u = resultMsg.usage ?? {};
          usage.inputTokens += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          usage.outputTokens += u.output_tokens ?? 0;
          usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + (u.cache_read_input_tokens ?? 0);
          usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

          if (resultMsg.subtype !== "success") {
            const budget = resultMsg.subtype === "error_max_turns" || resultMsg.subtype === "error_max_budget_usd";
            status = budget ? "budget_exceeded" : "error";
            reason = resultMsg.subtype;
            if (budget) s.tracer.emit({ type: "budget_exceeded", step, reason: resultMsg.subtype });
            break;
          }

          answer = String(resultMsg.result ?? "").trim();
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
          verifyRetries++;
          prompt = feedbackMessage(failures);
        }
      } catch (err) {
        status = abort.signal.aborted ? "budget_exceeded" : "error";
        reason = abort.signal.aborted ? `max time (${s.budgets.maxWallClockMs}ms)` : err instanceof Error ? err.message : String(err);
        s.tracer.emit({ type: "error", step, message: reason });
      } finally {
        clearTimeout(timer);
      }

      return finishRun(s, { status, answer, reason, steps: step, usage, toolRecords, hookCtx: hookCtx(), costUsd, cancelled: o.signal?.aborted });
    },
  };
}

function zodShape(schema: unknown, toolName: string): z.ZodRawShape {
  if (schema instanceof z.ZodObject) return schema.shape;
  throw new Error(
    `Tool "${toolName}" needs a zod object input to run on the Claude Agent SDK runtime. ` +
      `For MCP tools, pass the MCP server to the SDK directly instead.`,
  );
}
