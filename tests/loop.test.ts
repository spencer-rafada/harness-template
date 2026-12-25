import { afterEach, describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  MockProvider,
  analyze,
  defineTool,
  denyPatterns,
  groundedNumbers,
  loadTraces,
  proposeImprovements,
  requirePattern,
  runAgent,
  type AgentConfig,
  type ModelProvider,
  type ToolResultPart,
  type Usage,
} from "../src/index.js";
import { otelExporter } from "../src/observe/exporters.js";
import exampleAgent from "../agents/example-stats/agent.js";

const runsDir = mkdtempSync(join(tmpdir(), "harness-test-"));

const echo = defineTool({
  name: "echo",
  description: "Echo text",
  input: z.object({ text: z.string() }),
  readOnly: true,
  async run({ text }) {
    return text;
  },
});

const write = defineTool({
  name: "write_db",
  description: "Run SQL",
  input: z.object({ sql: z.string() }),
  async run() {
    return "ok";
  },
});

const baseAgent = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "test",
  instructions: "Test agent.",
  tools: [echo, write],
  sensors: [],
  ...over,
});

function lastToolResults(p: MockProvider): ToolResultPart[] {
  const msgs = p.requests.at(-1)!.messages;
  const last = msgs.at(-1)!;
  return last.content.filter((c): c is ToolResultPart => c.type === "tool_result");
}

describe("agent loop", () => {
  it("runs tools and completes when sensors pass", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "echo", input: { text: "win rate 62.5" } }] },
      { text: "The win rate is 62.5%." },
    ]);
    const r = await runAgent({ provider, agent: baseAgent({ sensors: [groundedNumbers()] }), task: "x", runsDir });
    expect(r.status).toBe("completed");
    expect(r.toolRecords).toHaveLength(1);
    expect(r.steps).toBe(2);
  });

  it("sends sensor feedback and lets the agent fix its answer", async () => {
    const provider = new MockProvider([
      { text: "It is about 70%." },
      { toolCalls: [{ name: "echo", input: { text: "62.5" } }] },
      { text: "It is 62.5%." },
    ]);
    const r = await runAgent({ provider, agent: baseAgent({ sensors: [groundedNumbers()] }), task: "x", runsDir });
    expect(r.status).toBe("completed");
    const feedback = provider.requests[1]!.messages.at(-1)!.content[0] as { text: string };
    expect(feedback.text).toContain("not in any tool result");
  });

  it("stops with failed_verification after the retry cap", async () => {
    const provider = new MockProvider([{ text: "no sample size here" }]);
    const agent = baseAgent({
      sensors: [requirePattern("n", /n=\d+/, "add n")],
      budgets: { maxVerifyRetries: 1 },
    });
    const r = await runAgent({ provider, agent, task: "x", runsDir });
    expect(r.status).toBe("failed_verification");
    expect(r.steps).toBe(2);
  });

  it("enforces the step budget", async () => {
    const provider = new MockProvider(() => ({ toolCalls: [{ name: "echo", input: { text: String(Math.random()) } }] }));
    const r = await runAgent({ provider, agent: baseAgent({ budgets: { maxSteps: 3 } }), task: "x", runsDir });
    expect(r.status).toBe("budget_exceeded");
    expect(r.steps).toBe(3);
  });

  it("detects loops and tells the agent to change approach", async () => {
    const provider = new MockProvider((_req, turn) =>
      turn < 3 ? { toolCalls: [{ name: "echo", input: { text: "same" } }] } : { text: "done" },
    );
    await runAgent({ provider, agent: baseAgent({ budgets: { loopThreshold: 3 } }), task: "x", runsDir });
    const results = lastToolResults({ requests: provider.requests.slice(0, 4) } as MockProvider);
    expect(results[0]!.output).toContain("change your approach");
  });

  it("returns teaching errors for invalid input and unknown tools", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "echo", input: { wrong: 1 } }, { name: "nope", input: {} }] },
      { text: "done" },
    ]);
    await runAgent({ provider, agent: baseAgent(), task: "x", runsDir });
    const [invalid, unknown] = lastToolResults(provider);
    expect(invalid!.isError).toBe(true);
    expect(invalid!.output).toContain("Fix these fields");
    expect(unknown!.output).toContain("Available tools");
  });

  it("applies the policy to non-read-only tools", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "write_db", input: { sql: "DROP TABLE users" } }] },
      { text: "done" },
    ]);
    const agent = baseAgent({
      policy: denyPatterns([{ pattern: /drop table/i, reason: "Destructive SQL is blocked" }]),
    });
    const r = await runAgent({ provider, agent, task: "x", runsDir });
    expect(lastToolResults(provider)[0]!.output).toContain("Not allowed");
    expect(r.toolRecords[0]!.isError).toBe(true);
  });

  it("offloads large tool outputs to a file the agent can read", async () => {
    const big = "x".repeat(20_000);
    const provider = new MockProvider([{ toolCalls: [{ name: "echo", input: { text: big } }] }, { text: "done" }]);
    await runAgent({ provider, agent: baseAgent({ budgets: { maxToolOutputChars: 1_000 } }), task: "x", runsDir });
    const out = lastToolResults(provider)[0]!.output;
    expect(out.length).toBeLessThan(1_500);
    expect(out).toContain("read_artifact");
  });

  it("keeps the system prompt identical across turns (cache-friendly)", async () => {
    const provider = new MockProvider([{ toolCalls: [{ name: "echo", input: { text: "a" } }] }, { text: "done" }]);
    await runAgent({ provider, agent: baseAgent(), task: "x", runsDir });
    expect(provider.requests[0]!.system).toBe(provider.requests[1]!.system);
    expect(provider.requests[0]!.tools).toEqual(provider.requests[1]!.tools);
  });
});

describe("time limit during a model call", () => {
  /** Never answers, and ignores the signal. */
  const hung: ModelProvider = { id: "hung", complete: () => new Promise(() => {}) };
  /** Rejects as soon as its signal fires, like the SDK clients do. */
  const abortable: ModelProvider = {
    id: "abortable",
    complete: ({ signal }) =>
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Request was aborted.")))),
  };
  /** Plays the scripted turns, then hands over to `last`. */
  const then = (turns: ConstructorParameters<typeof MockProvider>[0] & unknown[], last: ModelProvider): ModelProvider => {
    const first = new MockProvider(turns);
    return { id: "then", complete: (req) => (first.requests.length < turns.length ? first : last).complete(req) };
  };
  /** Records the signal each call gets, and whether it had already fired when the call started. */
  const recordSignals = (inner: ModelProvider) => {
    const signals: Array<AbortSignal | undefined> = [];
    const firedAtStart: Array<boolean | undefined> = [];
    const provider: ModelProvider = {
      id: inner.id,
      complete: (req) => {
        signals.push(req.signal);
        firedAtStart.push(req.signal?.aborted);
        return inner.complete(req);
      },
    };
    return { provider, signals, firedAtStart };
  };
  const events = (r: { traceFile: string }) =>
    readFileSync(r.traceFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const limit = (maxWallClockMs: number) => baseAgent({ budgets: { maxWallClockMs } });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends the run at the limit when the model call never returns", { timeout: 2_000 }, async () => {
    const r = await runAgent({ provider: hung, agent: limit(50), task: "x", runsDir });
    expect(r.status).toBe("budget_exceeded");
    expect(r.reason).toBe("max time (50ms)");
  });

  it.each([hung, abortable])("aborts the call's signal at the limit and doesn't report the abort as an error ($id)", { timeout: 2_000 }, async (inner) => {
    const { provider, signals, firedAtStart } = recordSignals(inner);
    const r = await runAgent({ provider, agent: limit(50), task: "x", runsDir });
    expect(r.status).toBe("budget_exceeded");
    expect(r.reason).toBe("max time (50ms)");
    expect(events(r).some((e) => e.type === "error")).toBe(false);
    expect(firedAtStart).toEqual([false]);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });

  it("marks the call as cut off in the trace, with no token counts", { timeout: 2_000 }, async () => {
    const r = await runAgent({ provider: hung, agent: limit(50), task: "x", runsDir });
    const [call, stop] = events(r).slice(-3);
    expect(call).toMatchObject({ type: "model_call", step: 1, provider: "hung", cutOff: true });
    expect(call!.latencyMs).toBeGreaterThan(0);
    for (const key of ["inputTokens", "outputTokens", "cachedInputTokens"]) expect(call).not.toHaveProperty(key);
    expect(stop).toMatchObject({ type: "budget_exceeded", step: 1, reason: "max time (50ms)" });
  });

  it("stops a slow final answer, and keeps the last text before it", { timeout: 2_000 }, async () => {
    const slow: ModelProvider = {
      id: "slow",
      complete: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ content: [{ type: "text", text: "late" }], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } }), 300),
        ),
    };
    const provider = then([{ text: "Looking.", toolCalls: [{ name: "echo", input: { text: "a" } }] }], slow);
    const r = await runAgent({ provider, agent: limit(100), task: "x", runsDir });
    expect(r.status).toBe("budget_exceeded");
    expect(r.answer).toBe("Looking.");
  });

  it.each([hung, abortable])("ends with aborted when the caller's signal fires during a call, and aborts the call's signal ($id)", { timeout: 2_000 }, async (inner) => {
    const { provider, signals, firedAtStart } = recordSignals(inner);
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 20);
    const r = await runAgent({ provider, agent: baseAgent(), task: "x", runsDir, signal: caller.signal });
    expect(r.status).toBe("error");
    expect(r.reason).toBe("aborted");
    expect(events(r).filter((e) => e.type === "model_call")).toMatchObject([{ cutOff: true }]);
    expect(events(r).some((e) => e.type === "budget_exceeded")).toBe(false);
    expect(firedAtStart).toEqual([false]);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });

  it("doesn't start a call when the caller's signal or the limit fires in beforeModel", async () => {
    const caller = new AbortController();
    const provider = new MockProvider([{ text: "done" }]);
    const aborted = await runAgent({
      provider,
      agent: baseAgent({ hooks: { beforeModel: () => caller.abort() } }),
      task: "x",
      runsDir,
      signal: caller.signal,
    });
    expect(aborted).toMatchObject({ status: "error", reason: "aborted", steps: 0 });

    const slowHook = { beforeModel: () => new Promise<void>((resolve) => setTimeout(resolve, 60)) };
    const late = await runAgent({ provider, agent: { ...limit(30), hooks: slowHook }, task: "x", runsDir });
    expect(late).toMatchObject({ status: "budget_exceeded", reason: "max time (30ms)", steps: 0 });
    expect(provider.requests).toHaveLength(0);
  });

  it("keeps a provider's own error when it comes before the limit", async () => {
    const provider: ModelProvider = { id: "broken", complete: () => Promise.reject(new Error("overloaded")) };
    const r = await runAgent({ provider, agent: limit(5_000), task: "x", runsDir });
    expect(r).toMatchObject({ status: "error", reason: "overloaded" });
  });

  it("treats a limit set to undefined as no limit", async () => {
    const provider: ModelProvider = {
      id: "brief",
      complete: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ content: [{ type: "text", text: "done" }], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } }), 30),
        ),
    };
    const r = await runAgent({ provider, agent: baseAgent(), budgets: { maxWallClockMs: undefined }, task: "x", runsDir });
    expect(r.status).toBe("completed");
  });

  it("can resume a run stopped on its first call", { timeout: 2_000 }, async () => {
    const first = await runAgent({ provider: hung, agent: limit(50), task: "count the maps", runsDir });
    const provider = new MockProvider([{ text: "finished" }]);
    const r = await runAgent({ provider, agent: baseAgent(), runsDir, resume: first.runId });
    expect(r).toMatchObject({ status: "completed", answer: "finished" });
    expect(JSON.stringify(provider.requests[0]!.messages)).toContain("count the maps");
  });

  it("can resume a run stopped after a tool step, with its tool records", { timeout: 2_000 }, async () => {
    const provider = then([{ toolCalls: [{ name: "echo", input: { text: "62.5" } }] }], hung);
    const first = await runAgent({ provider, agent: limit(100), task: "x", runsDir });
    expect(first.status).toBe("budget_exceeded");
    const r = await runAgent({ provider: new MockProvider([{ text: "62.5" }]), agent: baseAgent(), runsDir, resume: first.runId });
    expect(r.status).toBe("completed");
    expect(r.toolRecords.map((t) => t.output)).toEqual(["62.5"]);
  });

  it.each(["completed", "error"])("leaves no timer or listener behind when a run ends with %s", async (status) => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const during: number[][] = [];
    const held = () => [vi.getTimerCount(), getEventListeners(caller.signal, "abort").length];
    const provider: ModelProvider = {
      id: "watch",
      async complete() {
        during.push(held());
        if (status === "error") throw new Error("overloaded");
        return { content: [{ type: "text", text: "done" }], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const r = await runAgent({ provider, agent: baseAgent(), task: "x", runsDir, signal: caller.signal });
    expect(r.status).toBe(status);
    expect(during).toEqual([[1, 1]]);
    expect(held()).toEqual([0, 0]);
  });

  it("holds a limit longer than one timer can run", async () => {
    vi.useFakeTimers();
    const longest = 2 ** 31 - 1; // setTimeout fires at once above this
    let ended: string | undefined;
    const run = runAgent({ provider: hung, agent: limit(longest + 1_000), task: "x", runsDir }).then((r) => (ended = r.status));
    await vi.advanceTimersByTimeAsync(longest + 500);
    expect(ended).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(ended).toBe("budget_exceeded");
    await run;
  });
});

describe("cost", () => {
  afterEach(() => vi.restoreAllMocks());

  /** 1,000 uncached + 10,000 read + 2,000 written, 500 out: $0.007 on claude-haiku-4-5, $0.0155 with all input at its full price. */
  const cachedCall: Usage = { inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2_000, outputTokens: 500 };
  const haiku = { inputPerMTok: 1, outputPerMTok: 5 };

  /** Calls `echo` until its `calls`-th call, which answers. */
  const model = (over: Partial<ModelProvider> & { usage?: Usage; calls?: number } = {}): ModelProvider => {
    const { usage = cachedCall, calls = 1, ...rest } = over;
    let n = 0;
    return {
      id: "anthropic:claude-haiku-4-5",
      pricedAs: "anthropic:claude-haiku-4-5",
      complete: async () => {
        n++;
        return n >= calls
          ? { content: [{ type: "text", text: "Done." }], stopReason: "end", usage }
          : { content: [{ type: "tool_call", id: `c${n}`, name: "echo", input: { text: `${n}` } }], stopReason: "tool_use", usage };
      },
      ...rest,
    };
  };
  const events = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("a budget that input at full price would reach doesn't stop a cached run", async () => {
    // At full price the second call would bring it to $0.031.
    const r = await runAgent({ provider: model({ calls: 3 }), agent: baseAgent(), task: "x", runsDir, pricing: haiku, budgets: { maxCostUsd: 0.025 } });
    expect(r).toMatchObject({ status: "completed", steps: 3 });
    expect(r.costUsd).toBeCloseTo(0.021, 10);
    expect(events(r.traceFile).find((e) => e.type === "model_call")).toMatchObject({ cachedInputTokens: 10_000, cacheWriteInputTokens: 2_000 });
    expect(r.usage).toEqual({ inputTokens: 39_000, cachedInputTokens: 30_000, cacheWriteInputTokens: 6_000, outputTokens: 1_500 });
  });

  it("the budget stops the run once the cached-price sum reaches it", async () => {
    const r = await runAgent({ provider: model({ calls: 9 }), agent: baseAgent(), task: "x", runsDir, pricing: haiku, budgets: { maxCostUsd: 0.02 } });
    expect(r).toMatchObject({ status: "budget_exceeded", steps: 3, reason: "max cost ($0.02)" });
    expect(r.costUsd).toBeCloseTo(0.021, 10);
  });

  it("the higher price goes by each call's input, not the run's", async () => {
    const key = "anthropic:claude-haiku-5-5";
    const usage = { inputTokens: 60_000, outputTokens: 0 };
    const r = await runAgent({ provider: model({ id: key, pricedAs: key, usage, calls: 2 }), agent: baseAgent(), task: "x", runsDir, pricing: haiku });
    expect(r.usage.inputTokens).toBe(120_000);
    expect(r.costUsd).toBeCloseTo(0.012, 10);
  });

  it("the planning model's call is priced as the planning model", async () => {
    const plan = model({ id: "anthropic:claude-opus-5", pricedAs: "anthropic:claude-opus-5", calls: 9 });
    const r = await runAgent({ provider: model(), routing: { plan }, agent: baseAgent(), task: "x", runsDir, pricing: haiku });
    expect(r.steps).toBe(2);
    expect(r.costUsd).toBeCloseTo(0.035 + 0.007, 10);
  });

  it("without prices in the settings there is no cost, no cap and no log line, even for a listed model", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const key = "openai:gpt-5.4-pro";
    const r = await runAgent({ provider: model({ id: key, pricedAs: key, calls: 2 }), agent: baseAgent(), task: "x", runsDir, budgets: { maxCostUsd: 0.0001 } });
    expect(r.status).toBe("completed");
    expect(r).toHaveProperty("costUsd", undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a priced run with no finished call costs 0", async () => {
    const r = await runAgent({ provider: model({ complete: () => Promise.reject(new Error("down")) }), agent: baseAgent(), task: "x", runsDir, pricing: haiku });
    expect(r).toMatchObject({ status: "error", costUsd: 0 });
  });

  it("a model with no known cached price says so once across calls and runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let run = 0; run < 2; run++) {
      const r = await runAgent({ provider: model({ id: "custom:once", pricedAs: undefined, calls: 2 }), agent: baseAgent(), task: "x", runsDir, pricing: haiku });
      expect(r.costUsd).toBeCloseTo(0.031, 10);
    }
    expect(warn.mock.calls.filter(([line]) => String(line).includes("custom:once"))).toHaveLength(1);
  });
});

describe("trace readers and a cut-off call", () => {
  const cutOff = { type: "model_call", runId: "r1", step: 1, provider: "p", latencyMs: 50, cutOff: true };

  it("otelExporter sends no token counts for it", () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const span = { setAttributes() {}, setStatus() {}, addEvent() {}, end() {} };
    const tracer = {
      startSpan(name: string, o: { attributes: Record<string, unknown> }) {
        spans.push({ name, attributes: o.attributes });
        return span;
      },
    };
    const send = otelExporter({ tracer: tracer as never });
    send({ type: "run_start", runId: "r1", agent: "a", provider: "p" });
    send(cutOff);
    send({ ...cutOff, cutOff: undefined, inputTokens: 7, outputTokens: 3, cacheWriteInputTokens: 2, stopReason: "end" });
    const [, cut, whole] = spans.map((s) => s.attributes);
    expect(cut!["harness.cut_off"]).toBe(true);
    expect(Object.keys(cut!).filter((k) => k.startsWith("gen_ai.usage") || k.startsWith("gen_ai.response"))).toEqual([]);
    expect(whole).toMatchObject({ "gen_ai.usage.input_tokens": 7, "gen_ai.usage.output_tokens": 3, "gen_ai.usage.cache_creation_input_tokens": 2 });
  });

  it("the console echo and the improve prompt say it was cut off", { timeout: 2_000 }, async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((l) => void lines.push(String(l)));
    const agent = baseAgent({ budgets: { maxWallClockMs: 50 } });
    const hung: ModelProvider = { id: "hung", complete: () => new Promise(() => {}) };
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    const r = await runAgent({ provider: hung, agent, task: "x", runsDir: dir, echo: true });
    log.mockRestore();
    expect(lines.find((l) => l.includes("model"))).toMatch(/cut off, tokens unknown/);

    const writer = new MockProvider([{ text: "none" }]);
    await proposeImprovements({ provider: writer, agent, analysis: analyze(loadTraces(dir)), runsDir: dir });
    const prompt = JSON.stringify(writer.requests[0]!.messages);
    expect(prompt).toContain("model: (cut off before it answered)");
    expect(prompt).toContain("max time (50ms)");
  });
});

describe("agent template", () => {
  it("includes shared tools, sensors, and policy", async () => {
    const { agent } = await import("../agents/_template/agent.js");
    const { sharedTools, sharedSensors } = await import("../shared/index.js");
    for (const t of sharedTools) expect(agent.tools).toContain(t);
    for (const s of sharedSensors) expect(agent.sensors).toContain(s);
    expect(agent.policy).toBeDefined();
  });
});

describe("example-stats agent", () => {
  it("answers with grounded numbers and a sample size", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "query", input: { filter: { team: "Falcons" }, metric: "win_rate" } }] },
      { text: "The Falcons win 62.5% of their maps (n=8 matches)." },
    ]);
    const r = await runAgent({ provider, agent: exampleAgent, task: "Falcons win rate?", runsDir });
    expect(r.status).toBe("completed");
    expect(r.toolRecords[0]!.output).toContain("62.5");
  });

  it("lists skills in the prompt and loads them on demand", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "load_skill", input: { name: "compare-teams" } }] },
      { text: "No data to compare yet (no matches queried)." },
    ]);
    const r = await runAgent({ provider, agent: exampleAgent, task: "compare", runsDir });
    expect(provider.requests[0]!.system).toContain("compare-teams");
    expect(provider.requests[0]!.system).not.toContain("Compare only maps where both teams");
    expect(r.toolRecords[0]!.output).toContain("Compare only maps where both teams");
  });
});
