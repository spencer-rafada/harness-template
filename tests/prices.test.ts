import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Usage } from "../src/index.js";

/** Not any listed model's prices. */
const settings = { inputPerMTok: 7, outputPerMTok: 9 };

/** Loaded again for each test: "once per process" is remembered in the module. */
let prices: typeof import("../src/providers/prices.js");
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeEach(async () => {
  vi.resetModules();
  prices = await import("../src/providers/prices.js");
  warn.mockClear();
});

const price = (key: string, usage: Usage, s = settings) => prices.callCost(usage, { id: key, pricedAs: key }, s);
const lines = () => warn.mock.calls.map((c) => String(c[0]));

/** 1,000 uncached + 10,000 read + 2,000 written, 500 out. */
const small: Usage = { inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2_000, outputTokens: 500 };
/** 100,000 uncached + 200,000 read + 3,000 written, 1,000 out. Above every threshold. */
const large: Usage = { inputTokens: 303_000, cachedInputTokens: 200_000, cacheWriteInputTokens: 3_000, outputTokens: 1_000 };

/** Dollars for `small` and for `large`. Written out, so a wrong number in the table fails here. */
const PUBLISHED: Array<[key: string, small: number, large: number]> = [
  ["anthropic:claude-fable-5-2", 0.05, 0.91],
  ["anthropic:claude-mythos-5-2", 0.05, 0.91],
  ["anthropic:claude-fable-5-1", 0.0625, 1.1375],
  ["anthropic:claude-mythos-5-1", 0.0625, 1.1375],
  ["anthropic:claude-fable-5", 0.07, 1.2875],
  ["anthropic:claude-mythos-5", 0.07, 1.2875],
  ["anthropic:claude-opus-5-6", 0.026, 0.475],
  ["anthropic:claude-opus-5-5", 0.026, 0.475],
  ["anthropic:claude-opus-5", 0.035, 0.64375],
  ["anthropic:claude-opus-4-8", 0.035, 0.64375],
  ["anthropic:claude-opus-4-7", 0.035, 0.64375],
  ["anthropic:claude-opus-4-6", 0.035, 0.64375],
  ["anthropic:claude-opus-4-5", 0.035, 0.64375],
  ["anthropic:claude-sonnet-5-6", 0.013, 0.2375],
  ["anthropic:claude-sonnet-5-5", 0.013, 0.2375],
  ["anthropic:claude-sonnet-5", 0.014, 0.2575],
  ["anthropic:claude-sonnet-4-6", 0.021, 0.38625],
  ["anthropic:claude-haiku-5-5", 0.0007, 0.064375],
  ["anthropic:claude-haiku-4-5", 0.007, 0.12875],
  ["openai:gpt-6.3-astra", 0.052, 1.88],
  ["openai:gpt-6.2-astra", 0.052, 1.88],
  ["openai:gpt-6-astra", 0.07, 2.55],
  ["openai:gpt-6.2-sol", 0.013, 0.47],
  ["openai:gpt-6.1-sol", 0.013, 0.47],
  ["openai:gpt-6-sol", 0.014, 0.51],
  ["openai:gpt-6.1-terra", 0.0065, 0.235],
  ["openai:gpt-6-luna", 0.0007, 0.0255],
  ["openai:gpt-5.6-sol", 0.0375, 1.2825],
  ["openai:gpt-5.6-terra", 0.015, 0.513],
  ["openai:gpt-5.6-luna", 0.0015, 0.0513],
  ["openai:gpt-5.5", 0.035, 1.275],
  ["openai:gpt-5.4", 0.0175, 0.6375],
  ["openai:gpt-5.5-pro", 0.48, 18.45],
  ["openai:gpt-5.4-pro", 0.48, 18.45],
  ["openai:gpt-5.4-mini", 0.00525, 0.09675],
  ["openai:gpt-5.4-nano", 0.001425, 0.02585],
  ["openai:gpt-5.2", 0.014, 0.22925],
  ["openai:gpt-5.2-pro", 0.357, 6.531],
  ["openai:gpt-5.1", 0.01, 0.16375],
  ["openai:gpt-4.1", 0.015, 0.314],
  ["openai:gpt-4.1-mini", 0.003, 0.0628],
  ["openai:gpt-4o", 0.025, 0.5175],
  ["openai:gpt-4o-mini", 0.0015, 0.03105],
];

describe("published prices", () => {
  it.each(PUBLISHED)("%s", (key, smallUsd, largeUsd) => {
    expect(price(key, small)).toBeCloseTo(smallUsd, 10);
    expect(price(key, large)).toBeCloseTo(largeUsd, 10);
  });

  it("the list above names every model in the table", () => {
    expect(PUBLISHED.map(([key]) => key).sort()).toEqual(Object.keys(prices.PUBLISHED_PRICES).sort());
  });

  it("prices uncached input, cache reads, cache writes and output each at its own price", () => {
    const M = 1_000_000;
    const key = "anthropic:claude-sonnet-4-6";
    expect(price(key, { inputTokens: M, outputTokens: 0 })).toBeCloseTo(3);
    expect(price(key, { inputTokens: M, cachedInputTokens: M, outputTokens: 0 })).toBeCloseTo(0.3);
    expect(price(key, { inputTokens: M, cacheWriteInputTokens: M, outputTokens: 0 })).toBeCloseTo(3.75);
    expect(price(key, { inputTokens: 0, outputTokens: M })).toBeCloseTo(15);
  });

  it.each([
    // [model, last input at the lower price, its cost, the cost of one token more], half of the input read from the cache
    ["anthropic:claude-haiku-5-5", 100_000, 0.0055, 0.0275005],
    ["openai:gpt-5.5", 272_000, 0.748, 1.49601],
  ])("%s: one input token over the threshold puts the whole request at the higher price", (key, limit, atLimit, over) => {
    expect(price(key, { inputTokens: limit, cachedInputTokens: limit / 2, outputTokens: 0 })).toBeCloseTo(atLimit, 10);
    expect(price(key, { inputTokens: limit + 1, cachedInputTokens: limit / 2, outputTokens: 0 })).toBeCloseTo(over, 10);
  });

  it("a dated Anthropic id is the same model", () => {
    expect(price("anthropic:claude-haiku-4-5-20251001", small)).toBeCloseTo(0.007, 10);
  });

  it.each(["anthropic:claude-opus", "anthropic:claude-opus-5-9", "openai:gpt-5.4-2026-03-05", "openai:gpt-5.4-20260305", "openai:claude-opus-5", "openai:other/gpt-5.4"])(
    "%s isn't listed, so the settings price it",
    (key) => {
      expect(price(key, small)).toBeCloseTo((13_000 * 7 + 500 * 9) / 1e6, 10);
    },
  );
});

describe("what the cost says in the log", () => {
  it("a model that isn't listed: input in full at the settings' price, said once", () => {
    for (let i = 0; i < 3; i++) expect(price("openai:unlisted", small)).toBeCloseTo(0.0955, 10);
    expect(lines()).toEqual([expect.stringMatching(/^\[cost\] openai:unlisted: .*all its input counts at the input price in the settings/)]);
  });

  it("a listed model with no published cached price: input in full at the published price, said once", () => {
    for (let i = 0; i < 3; i++) expect(price("openai:gpt-5.2-pro", small, { inputPerMTok: 21, outputPerMTok: 168 })).toBeCloseTo(0.357, 10);
    expect(lines()).toEqual([expect.stringMatching(/^\[cost\] openai:gpt-5.2-pro: .*cached price isn't published/)]);
  });

  it("settings that differ from the published prices: the published ones win, said once", () => {
    for (let i = 0; i < 3; i++) expect(price("anthropic:claude-haiku-4-5", small)).toBeCloseTo(0.007, 10);
    expect(lines()).toEqual([expect.stringMatching(/^\[cost\] anthropic:claude-haiku-4-5: .*\$1 in, \$5 out/)]);
  });

  it("both at once is still one line", () => {
    price("openai:gpt-5.5-pro", small);
    price("openai:gpt-5.5-pro", small);
    expect(lines()).toHaveLength(1);
  });

  it("each model has its own line", () => {
    for (const key of ["openai:a", "openai:b", "openai:a"]) price(key, small);
    expect(lines()).toHaveLength(2);
  });

  it("nothing when the settings match, even for a model with no charge for cache writes", () => {
    price("openai:gpt-5.4", small, { inputPerMTok: 2.5, outputPerMTok: 15 });
    expect(lines()).toEqual([]);
  });
});
