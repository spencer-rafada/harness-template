import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest } from "../src/index.js";
import { AnthropicProvider, OpenAIProvider } from "../src/providers/index.js";
import { callCost } from "../src/providers/prices.js";

/** What the clients sent. No request leaves the process: global fetch is a stub. */
let signals: AbortSignal[] = [];
/** How the stub answers. */
let answer: "hang" | "500";

beforeEach(() => {
  signals = [];
  vi.stubEnv("HARNESS_MAX_RETRIES", "3");
  vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (answer === "500") return Promise.resolve(new Response("{}", { status: 500 }));
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const request = (signal: AbortSignal): CompletionRequest => ({
  system: "s",
  messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
  tools: [],
  maxTokens: 10,
  signal,
});

describe.each([
  ["anthropic", () => new AnthropicProvider("test-model", { apiKey: "test" })],
  ["openai", () => new OpenAIProvider("test-model", { apiKey: "test", baseURL: "http://localhost/v1" })],
])("%s provider and the request's signal", (_name, create) => {
  it.each([
    ["while it waits for the answer", "hang"],
    ["while it waits to retry a 500", "500"],
  ] as const)("stops the call %s, without another try", { timeout: 2_000 }, async (_when, how) => {
    answer = how;
    const caller = new AbortController();
    const call = create().complete(request(caller.signal));
    const outcome = call.then(
      () => "answered",
      () => "rejected",
    );
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20)); // let a 500 reach the retry wait
    caller.abort();
    // The first retry comes 375 ms or more after the 500, so a rejection by then is the abort's.
    const late = new Promise((resolve) => setTimeout(() => resolve("still pending"), 200));
    expect(await Promise.race([outcome, late])).toBe("rejected");
    expect(signals).toHaveLength(1);
    if (how === "hang") expect(signals[0]!.aborted).toBe(true);
  });
});

describe("cache writes and prices", () => {
  /** Answers every request with this body. */
  const answerWith = (body: object) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  const anthropicAnswer = (usage: object) => ({ id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage });
  const openaiAnswer = (usage?: object) => ({ id: "c", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage });
  const call = () => request(new AbortController().signal);
  const settings = { inputPerMTok: 1000, outputPerMTok: 1000 };

  it("anthropic: reads and writes are part of inputTokens", async () => {
    answerWith(anthropicAnswer({ input_tokens: 1000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000, output_tokens: 500 }));
    const provider = new AnthropicProvider("claude-haiku-4-5", { apiKey: "test" });
    const { usage } = await provider.complete(call());
    expect(usage).toEqual({ inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2000, outputTokens: 500 });
    expect(callCost(usage, provider, settings)).toBeCloseTo(0.007, 10);
  });

  it("anthropic: null counts are 0", async () => {
    answerWith(anthropicAnswer({ input_tokens: 1000, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 500 }));
    const { usage } = await new AnthropicProvider("claude-haiku-4-5", { apiKey: "test" }).complete(call());
    expect(usage).toEqual({ inputTokens: 1000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 500 });
  });

  it("openai: reads and writes are part of inputTokens", async () => {
    answerWith(openaiAnswer({ prompt_tokens: 13_000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 10_000, cache_write_tokens: 2000 } }));
    vi.stubEnv("OPENAI_BASE_URL", "");
    const provider = new OpenAIProvider("gpt-6-sol", { apiKey: "test" });
    const { usage } = await provider.complete(call());
    expect(usage).toEqual({ inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2000, outputTokens: 500 });
    expect(callCost(usage, provider, settings)).toBeCloseTo(0.014, 10);
  });

  it("openai: no usage or no details count as 0", async () => {
    const usageOf = async (usage?: object) => {
      answerWith(openaiAnswer(usage)); // before the client, which keeps the fetch it finds
      return (await new OpenAIProvider("gpt-6-sol", { apiKey: "test" }).complete(call())).usage;
    };
    expect(await usageOf()).toEqual({ inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0 });
    expect(await usageOf({ prompt_tokens: 9, completion_tokens: 1 })).toEqual({ inputTokens: 9, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1 });
  });

  it.each([
    ["", 0.014],
    ["https://api.openai.com/v1", 0.014],
    ["https://eu.api.openai.com/v1", 13.5],
    ["https://api.openai.com.example.com/v1", 13.5],
    ["http://localhost:11434/v1", 13.5],
  ])("openai: a listed name on OPENAI_BASE_URL=%s", (baseURL, usd) => {
    vi.stubEnv("OPENAI_BASE_URL", baseURL);
    const provider = new OpenAIProvider("gpt-6-sol", { apiKey: "test" });
    expect(provider.id).toBe("openai:gpt-6-sol");
    const usage = { inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2000, outputTokens: 500 };
    expect(callCost(usage, provider, settings)).toBeCloseTo(usd, 10);
  });
});
