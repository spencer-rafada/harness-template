import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest } from "../src/index.js";
import { AnthropicProvider, OpenAIProvider } from "../src/providers/index.js";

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
