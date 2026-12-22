import type { ModelProvider } from "../core/types.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAIProvider } from "./openai.js";

export { AnthropicProvider } from "./anthropic.js";
export { OpenAIProvider } from "./openai.js";
export { MockProvider } from "./mock.js";

/** Add a provider here to make it available everywhere (CLI, evals, judges). */
export function createProvider(kind: string, model: string): ModelProvider {
  switch (kind) {
    case "anthropic":
      return new AnthropicProvider(model);
    case "openai":
      return new OpenAIProvider(model);
    default:
      throw new Error(`Unknown provider "${kind}". Use "anthropic" or "openai", or add one in src/providers/index.ts.`);
  }
}

export function providerFromEnv(prefix = "HARNESS"): ModelProvider {
  const kind = process.env[`${prefix}_PROVIDER`] || "anthropic";
  const model = process.env[`${prefix}_MODEL`];
  if (!model) throw new Error(`Set ${prefix}_MODEL in .env`);
  return createProvider(kind, model);
}

/** Judge model for inferential sensors. Falls back to the main model if not set. */
export function judgeFromEnv(): ModelProvider {
  if (process.env.HARNESS_JUDGE_MODEL) return providerFromEnv("HARNESS_JUDGE");
  return providerFromEnv("HARNESS");
}

/** Optional planning model for routing (HARNESS_PLAN_PROVIDER / HARNESS_PLAN_MODEL). */
export function planFromEnv(): ModelProvider | undefined {
  return process.env.HARNESS_PLAN_MODEL ? providerFromEnv("HARNESS_PLAN") : undefined;
}

export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
}

/** Undefined unless both prices are finite numbers above 0. */
export function pricingFromEnv(): Pricing | undefined {
  const pricing = {
    inputPerMTok: Number(process.env.HARNESS_PRICE_INPUT_PER_MTOK),
    outputPerMTok: Number(process.env.HARNESS_PRICE_OUTPUT_PER_MTOK),
  };
  return hasPrices(pricing) ? pricing : undefined;
}

export function hasPrices(p?: Pricing): p is Pricing {
  return p !== undefined && [p.inputPerMTok, p.outputPerMTok].every((v) => Number.isFinite(v) && v > 0);
}
