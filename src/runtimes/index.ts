/**
 * Pick a runtime by name. Add your own (Google ADK, Mastra, LangGraph, ...) by implementing
 * AgentRuntime and registering it here.
 *
 *   HARNESS_RUNTIME=native            (default) the template's own loop, any provider
 *   HARNESS_RUNTIME=claude-agent-sdk  Claude Code's loop as a library (Claude models)
 *   HARNESS_RUNTIME=openai-agents     OpenAI Agents SDK
 */
import type { AgentRuntime } from "./types.js";
import { nativeRuntime } from "./native.js";
import { hasPrices, planFromEnv, providerFromEnv, type Pricing } from "../providers/index.js";

export type { AgentRuntime, RuntimeRunOptions, HarnessToolBridge } from "./types.js";
export { nativeRuntime } from "./native.js";

export async function createRuntime(name: string): Promise<AgentRuntime> {
  switch (name) {
    case "native": {
      const plan = planFromEnv();
      return nativeRuntime(providerFromEnv(), plan ? { routing: { plan } } : {});
    }
    case "claude-agent-sdk": {
      // Loaded lazily so the native runtime works without the SDK's dependencies.
      const { claudeAgentSdkRuntime } = await import("./claude-agent-sdk.js");
      return claudeAgentSdkRuntime({
        builtinTools: process.env.HARNESS_BUILTIN_TOOLS?.split(",").map((t) => t.trim()).filter(Boolean),
      });
    }
    case "openai-agents": {
      const { openaiAgentsRuntime } = await import("./openai-agents.js");
      return openaiAgentsRuntime();
    }
    default:
      throw new Error(`Unknown runtime "${name}". Use native, claude-agent-sdk, or openai-agents (or add one in src/runtimes/index.ts).`);
  }
}

/**
 * Why a runtime can't enforce `maxCostUsd`, or undefined when it can. The one place that says
 * which runtimes enforce a cost cap and what they need. Takes a name ("native") or an id
 * ("native:anthropic:claude-sonnet-5-5"), so callers can check without creating the runtime.
 */
export function costCapProblem(runtime: string, pricing?: Pricing): string | undefined {
  const name = runtime.split(":")[0]!;
  switch (name) {
    case "native":
      return hasPrices(pricing)
        ? undefined
        : 'The "native" runtime needs prices to enforce a cost cap. Set HARNESS_PRICE_INPUT_PER_MTOK and HARNESS_PRICE_OUTPUT_PER_MTOK to numbers above 0.';
    case "claude-agent-sdk":
      return undefined; // the SDK works out the cost itself
    case "openai-agents":
      return 'The "openai-agents" runtime doesn\'t enforce a cost cap. Use native or claude-agent-sdk, or remove the cap.';
    default:
      return `The "${name}" runtime isn't listed as enforcing a cost cap. Remove the cap, or add the runtime to costCapProblem in src/runtimes/index.ts if it enforces one.`;
  }
}

export function runtimeFromEnv(): Promise<AgentRuntime> {
  return createRuntime(process.env.HARNESS_RUNTIME || "native");
}
