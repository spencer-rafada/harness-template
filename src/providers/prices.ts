/**
 * What one model call costs.
 *
 * Published prices, in USD per million tokens, read on 2026-12-25 from:
 *   https://platform.claude.com/docs/en/about-claude/pricing (cache writes: 5-minute)
 *   https://developers.openai.com/api/docs/pricing (standard tier; cache writes: 30-minute)
 */
import type { ModelProvider, Usage } from "../core/types.js";
import type { Pricing } from "./index.js";

/** Cache read `null`: the page has no cached price. Cache write `null`: the page lists no charge for writes, so they cost the input price. */
type Rates = [input: number, cacheRead: number | null, cacheWrite: number | null, output: number];

interface PublishedPrice {
  rates: Rates;
  /** A request with more input tokens than this, cached ones included, pays these rates for all its tokens. */
  over?: { inputTokens: number; rates: Rates };
}

const flat = (...rates: Rates): PublishedPrice => ({ rates });
const tiered = (rates: Rates, inputTokens: number, over: Rates): PublishedPrice => ({ rates, over: { inputTokens, rates: over } });

/** By `ModelProvider.pricedAs`. */
export const PUBLISHED_PRICES: Record<string, PublishedPrice> = {
  //                                 input, cache read, cache write, output
  "anthropic:claude-fable-5-2": flat(8, 0.2, 10, 40),
  "anthropic:claude-mythos-5-2": flat(8, 0.2, 10, 40),
  "anthropic:claude-fable-5-1": flat(10, 0.25, 12.5, 50),
  "anthropic:claude-mythos-5-1": flat(10, 0.25, 12.5, 50),
  "anthropic:claude-fable-5": flat(10, 1, 12.5, 50),
  "anthropic:claude-mythos-5": flat(10, 1, 12.5, 50),
  "anthropic:claude-opus-5-6": flat(4, 0.2, 5, 20),
  "anthropic:claude-opus-5-5": flat(4, 0.2, 5, 20),
  "anthropic:claude-opus-5": flat(5, 0.5, 6.25, 25),
  "anthropic:claude-opus-4-8": flat(5, 0.5, 6.25, 25),
  "anthropic:claude-opus-4-7": flat(5, 0.5, 6.25, 25),
  "anthropic:claude-opus-4-6": flat(5, 0.5, 6.25, 25),
  "anthropic:claude-opus-4-5": flat(5, 0.5, 6.25, 25),
  "anthropic:claude-sonnet-5-6": flat(2, 0.1, 2.5, 10),
  "anthropic:claude-sonnet-5-5": flat(2, 0.1, 2.5, 10),
  "anthropic:claude-sonnet-5": flat(2, 0.2, 2.5, 10),
  "anthropic:claude-sonnet-4-6": flat(3, 0.3, 3.75, 15),
  "anthropic:claude-haiku-5-5": tiered([0.1, 0.01, 0.125, 0.5], 100_000, [0.5, 0.05, 0.625, 2.5]),
  "anthropic:claude-haiku-4-5": flat(1, 0.1, 1.25, 5),

  "openai:gpt-6.3-astra": tiered([8, 0.4, 10, 40], 272_000, [16, 0.8, 20, 60]),
  "openai:gpt-6.2-astra": tiered([8, 0.4, 10, 40], 272_000, [16, 0.8, 20, 60]),
  "openai:gpt-6-astra": tiered([10, 1, 12.5, 50], 272_000, [20, 2, 25, 75]),
  "openai:gpt-6.2-sol": tiered([2, 0.1, 2.5, 10], 272_000, [4, 0.2, 5, 15]),
  "openai:gpt-6.1-sol": tiered([2, 0.1, 2.5, 10], 272_000, [4, 0.2, 5, 15]),
  "openai:gpt-6-sol": tiered([2, 0.2, 2.5, 10], 272_000, [4, 0.4, 5, 15]),
  "openai:gpt-6.1-terra": tiered([1, 0.05, 1.25, 5], 272_000, [2, 0.1, 2.5, 7.5]),
  "openai:gpt-6-luna": tiered([0.1, 0.01, 0.125, 0.5], 272_000, [0.2, 0.02, 0.25, 0.75]),
  "openai:gpt-5.6-sol": tiered([5, 0.5, 6.25, 30], 272_000, [10, 1, 12.5, 45]),
  "openai:gpt-5.6-terra": tiered([2, 0.2, 2.5, 12], 272_000, [4, 0.4, 5, 18]),
  "openai:gpt-5.6-luna": tiered([0.2, 0.02, 0.25, 1.2], 272_000, [0.4, 0.04, 0.5, 1.8]),
  "openai:gpt-5.5": tiered([5, 0.5, null, 30], 272_000, [10, 1, null, 45]),
  "openai:gpt-5.4": tiered([2.5, 0.25, null, 15], 272_000, [5, 0.5, null, 22.5]),
  "openai:gpt-5.5-pro": tiered([30, null, null, 180], 272_000, [60, null, null, 270]),
  "openai:gpt-5.4-pro": tiered([30, null, null, 180], 272_000, [60, null, null, 270]),
  "openai:gpt-5.4-mini": flat(0.75, 0.075, null, 4.5),
  "openai:gpt-5.4-nano": flat(0.2, 0.02, null, 1.25),
  "openai:gpt-5.2": flat(1.75, 0.175, null, 14),
  "openai:gpt-5.2-pro": flat(21, null, null, 168),
  "openai:gpt-5.1": flat(1.25, 0.125, null, 10),
  "openai:gpt-4.1": flat(2, 0.5, null, 8),
  "openai:gpt-4.1-mini": flat(0.4, 0.1, null, 1.6),
  "openai:gpt-4o": flat(2.5, 1.25, null, 10),
  "openai:gpt-4o-mini": flat(0.15, 0.075, null, 0.6),
};

/** `pricedAs` for a model called through an OpenAI client. Undefined on any other server, where the same name can have another price. */
export function openaiPricedAs(model: string, baseURL: string): string | undefined {
  return URL.parse(baseURL)?.origin === "https://api.openai.com" ? `openai:${model}` : undefined;
}

/**
 * USD for one model call. A listed model costs its published prices. Any other model, and a listed
 * one with no published cached price, counts all its input at the input price.
 */
export function callCost(usage: Usage, model: Pick<ModelProvider, "id" | "pricedAs">, settings: Pricing): number {
  const dollars = (perMTok: number, tokens: number) => (perMTok * tokens) / 1_000_000;
  const published = findPrice(model.pricedAs);
  if (!published) {
    logOnce(`[cost] ${model.id}: no published price is known for it, so all its input counts at the input price in the settings.`);
    return dollars(settings.inputPerMTok, usage.inputTokens) + dollars(settings.outputPerMTok, usage.outputTokens);
  }
  logPublished(model.id, published.rates, settings);

  const { rates, over } = published;
  const [input, cacheRead, cacheWrite, output] = over && usage.inputTokens > over.inputTokens ? over.rates : rates;
  const outputCost = dollars(output, usage.outputTokens);
  if (cacheRead === null) return dollars(input, usage.inputTokens) + outputCost;
  const read = usage.cachedInputTokens ?? 0;
  const written = usage.cacheWriteInputTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - read - written);
  return dollars(input, uncached) + dollars(cacheRead, read) + dollars(cacheWrite ?? input, written) + outputCost;
}

/** A dated Anthropic id (claude-haiku-4-5-20251001) is the same model as the one without its date. */
function findPrice(pricedAs?: string): PublishedPrice | undefined {
  if (!pricedAs) return undefined;
  return PUBLISHED_PRICES[pricedAs.startsWith("anthropic:") ? pricedAs.replace(/-\d{8}$/, "") : pricedAs];
}

function logPublished(id: string, [input, cacheRead, , output]: Rates, settings: Pricing) {
  const notes: string[] = [];
  if (settings.inputPerMTok !== input || settings.outputPerMTok !== output)
    notes.push(`costs its published prices ($${input} in, $${output} out per million tokens), not the ones in the settings`);
  if (cacheRead === null) notes.push("its cached price isn't published, so all its input counts at the input price");
  if (notes.length) logOnce(`[cost] ${id}: ${notes.join("; ")}.`);
}

const logged = new Set<string>();

/** Once per process. On stderr: stdout can be carrying JSON logs. */
function logOnce(line: string) {
  if (logged.has(line)) return;
  logged.add(line);
  console.warn(line);
}
