import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setDefaultOpenAIClient } from "@openai/agents";
import { z } from "zod";
import {
  MockProvider,
  askFor,
  defineTool,
  fillClaims,
  groundedNumbers,
  nativeRuntime,
  runEvals,
  staticApprover,
  subagentTool,
  type AgentConfig,
  type AgentRuntime,
} from "../src/index.js";
import { claudeAgentSdkRuntime, type ClaudeQueryFn } from "../src/runtimes/claude-agent-sdk.js";
import { openaiAgentsRuntime, type OpenAIRunFn } from "../src/runtimes/openai-agents.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-rt-"));

const stats = defineTool({
  name: "get_stat",
  description: "Returns the win rate for a team as a percentage.",
  input: z.object({ team: z.string() }),
  readOnly: true,
  async run({ team }) {
    return JSON.stringify({ team, win_rate_pct: 62.5, n: 8 });
  },
});

const send = defineTool({
  name: "send_report",
  description: "Sends the report to the coach by email.",
  input: z.object({ to: z.string() }),
  async run({ to }) {
    return `sent to ${to}`;
  },
});

const agent = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "rt",
  instructions: "Answer with numbers from tools.",
  tools: [stats, send],
  sensors: [groundedNumbers()],
  policy: askFor([{ tool: "send_report", reason: "Emails a customer" }]),
  ...over,
});

/** Fake Claude Agent SDK: calls harness tools like the SDK would, then returns a result. */
function fakeClaude(answers: string[]): { fn: ClaudeQueryFn; calls: any[] } {
  const calls: any[] = [];
  const fn: ClaudeQueryFn = async function* (params, harness) {
    calls.push(params);
    const i = calls.length - 1;
    if (i === 0) {
      await harness.callTool("get_stat", { team: "Falcons" });
      await harness.callTool("send_report", { to: "coach@example.com" });
    }
    yield { type: "assistant", message: { content: [{ type: "text", text: answers[i] }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 }, stop_reason: "end_turn" } };
    yield { type: "result", subtype: "success", result: answers[i], session_id: "sess-1", total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 } };
  };
  return { fn, calls };
}

describe("claude-agent-sdk runtime", () => {
  it("exposes agent tools via MCP with harness guards, runs sensors, and resumes the session on failure", async () => {
    const { fn, calls } = fakeClaude(["About 70%.", "62.5% (n=8)."]);
    const rt = claudeAgentSdkRuntime({ model: "claude-test", queryFn: fn });
    const r = await rt.run({ agent: agent(), task: "Falcons win rate?", runsDir: tmp(), approver: staticApprover(false) });

    const opts = calls[0].options;
    expect(opts.tools).toEqual([]); // built-in Claude Code tools off by default
    expect(opts.allowedTools).toContain("mcp__harness__get_stat");
    expect(typeof opts.systemPrompt).toBe("string");
    expect(opts.settingSources).toEqual([]);
    expect(opts.settings).toEqual({ disableClaudeAiConnectors: true }); // no org connectors in runs
    expect(opts.strictMcpConfig).toBeUndefined(); // exits at startup where managed-mcp.json exists

    expect(r.toolRecords.find((t) => t.name === "send_report")!.output).toContain("did not approve");
    expect(calls[1].options.resume).toBe("sess-1");
    expect(calls[1].prompt).toContain("not in any tool result");
    expect(r.status).toBe("completed");
    expect(r.costUsd).toBeCloseTo(0.02);
    expect(r.usage).toEqual({ inputTokens: 320, cachedInputTokens: 100, cacheWriteInputTokens: 20, outputTokens: 40 });
    expect(r.cacheHitRate).toBeCloseTo(50 / 160);
  });

  it("maps SDK budget errors to budget_exceeded", async () => {
    const fn: ClaudeQueryFn = async function* () {
      yield { type: "result", subtype: "error_max_turns", session_id: "s", total_cost_usd: 0, usage: {} };
    };
    const r = await claudeAgentSdkRuntime({ queryFn: fn }).run({ agent: agent(), task: "x", runsDir: tmp() });
    expect(r.status).toBe("budget_exceeded");
  });

  it("applies the agent policy to built-in tools through canUseTool", async () => {
    const { fn, calls } = fakeClaude(["62.5 (n=8)"]);
    await claudeAgentSdkRuntime({ queryFn: fn, builtinTools: ["Bash"] }).run({
      agent: agent({ policy: askFor([{ tool: "Bash", pattern: /rm/, reason: "Deletes files" }]) }),
      task: "x",
      runsDir: tmp(),
    });
    const decision = await calls[0].options.canUseTool("Bash", { command: "rm -rf /" });
    expect(decision.behavior).toBe("deny");
    expect(calls[0].options.tools).toEqual(["Bash"]);
  });

  it("denies tools that are not harness tools or listed built-ins, even without a policy", async () => {
    const { fn, calls } = fakeClaude(["62.5 (n=8)"]);
    await claudeAgentSdkRuntime({ queryFn: fn, builtinTools: ["Read"] }).run({
      agent: agent({ policy: undefined }),
      task: "x",
      runsDir: tmp(),
    });
    const canUseTool = calls[0].options.canUseTool;
    expect((await canUseTool("mcp__claude_ai_Gmail__send_message", { to: "a@example.com" })).behavior).toBe("deny");
    expect((await canUseTool("Bash", { command: "ls" })).behavior).toBe("deny");
    expect((await canUseTool("Read", { file_path: "x" })).behavior).toBe("allow");
    expect(calls[0].options.permissionMode).toBe("default"); // no classifier approves around canUseTool
  });

  it("allows a built-in listed by its legacy name under its current name", async () => {
    const { fn, calls } = fakeClaude(["62.5 (n=8)"]);
    await claudeAgentSdkRuntime({ queryFn: fn, builtinTools: ["Task"] }).run({
      agent: agent({ policy: undefined }),
      task: "x",
      runsDir: tmp(),
    });
    expect((await calls[0].options.canUseTool("Agent", {})).behavior).toBe("allow");
  });
});

describe("openai-agents runtime", () => {
  it("wraps tools with harness guards and continues the conversation on sensor failure", async () => {
    const inputs: any[] = [];
    const runFn: OpenAIRunFn = async (agent, input, _opts, harness) => {
      inputs.push(input);
      if (inputs.length === 1) await harness.callTool("get_stat", { team: "Falcons" });
      const answer = inputs.length === 1 ? "Roughly 71%." : "62.5% (n=8).";
      return { finalOutput: answer, history: [{ role: "user", content: "q" }, { role: "assistant", content: answer }], rawResponses: [{ usage: { inputTokens: 80, outputTokens: 10, inputTokensDetails: [{ cached_tokens: 40 }] } }] };
    };
    const r = await openaiAgentsRuntime({ model: "gpt-test", runFn }).run({ agent: agent(), task: "Falcons win rate?", runsDir: tmp() });
    expect(Array.isArray(inputs[1])).toBe(true);
    expect(JSON.stringify(inputs[1].at(-1))).toContain("not in any tool result");
    expect(r.status).toBe("completed");
    expect(r.usage.inputTokens).toBe(160);
    expect(r.cacheHitRate).toBeCloseTo(0.5);
  });

  describe("cost", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      setDefaultOpenAIClient(undefined as never);
    });

    /** Two responses of 200,000 input tokens: each is under gpt-6-sol's 272,000 threshold, their sum is over it. */
    const usage = { inputTokens: 200_000, outputTokens: 1000, inputTokensDetails: [{ cached_tokens: 150_000, cache_write_tokens: 20_000 }] };
    const runFn: OpenAIRunFn = async () => ({ finalOutput: "Done.", history: [], rawResponses: [{ usage }, { usage }] });
    const runWith = (model: unknown, pricing?: { inputPerMTok: number; outputPerMTok: number }) =>
      openaiAgentsRuntime({ model, runFn }).run({ agent: agent({ sensors: [] }), task: "x", runsDir: tmp(), pricing });
    const settings = { inputPerMTok: 1, outputPerMTok: 1 };
    const published = 2 * (0.06 + 0.03 + 0.05 + 0.01);
    const fromSettings = 0.402;

    it("prices each response at the published prices, with cache writes in the usage and the trace", async () => {
      vi.stubEnv("OPENAI_BASE_URL", "");
      const r = await runWith("gpt-6-sol", settings);
      expect(r.costUsd).toBeCloseTo(published, 10);
      expect(r.usage).toEqual({ inputTokens: 400_000, cachedInputTokens: 300_000, cacheWriteInputTokens: 40_000, outputTokens: 2000 });
      const call = readFileSync(r.traceFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "model_call");
      expect(call).toMatchObject({ inputTokens: 200_000, cacheWriteInputTokens: 20_000 });
    });

    it("has no cost without prices in the settings, even for a listed model", async () => {
      vi.stubEnv("OPENAI_BASE_URL", "");
      expect((await runWith("gpt-6-sol")).costUsd).toBeUndefined();
    });

    it("uses the settings on another server, set by OPENAI_BASE_URL or by the SDK's default client", async () => {
      vi.stubEnv("OPENAI_BASE_URL", "http://localhost/v1");
      expect((await runWith("gpt-6-sol", settings)).costUsd).toBeCloseTo(fromSettings, 10);
      vi.stubEnv("OPENAI_BASE_URL", "");
      setDefaultOpenAIClient({ baseURL: "http://localhost/v1" } as never);
      expect((await runWith("gpt-6-sol", settings)).costUsd).toBeCloseTo(fromSettings, 10);
    });

    it("uses the settings for a model instance: its name isn't known", async () => {
      vi.stubEnv("OPENAI_BASE_URL", "");
      expect((await runWith({ getResponse() {} }, settings)).costUsd).toBeCloseTo(fromSettings, 10);
    });
  });
});

describe("evals across runtimes", () => {
  it("runs the same eval cases on any runtime", async () => {
    const dir = tmp();
    const evalsFile = join(dir, "cases.json");
    writeFileSync(evalsFile, JSON.stringify([{ id: "wr", task: "Falcons win rate?", checks: [{ type: "contains", value: "62.5" }, { type: "tool_called", name: "get_stat" }] }]));
    const d = agent({ evalsFile });

    const native = nativeRuntime(new MockProvider([{ toolCalls: [{ name: "get_stat", input: { team: "Falcons" } }] }, { text: "62.5% (n=8)" }]));
    const sdk = claudeAgentSdkRuntime({ queryFn: fakeClaude(["62.5% (n=8)"]).fn });

    const a = await runEvals({ agent: d, runtime: native, runsDir: dir, quiet: true });
    const b = await runEvals({ agent: d, runtime: sdk, runsDir: dir, quiet: true });
    expect(a.passRate).toBe(1);
    expect(b.passRate).toBe(1);
    expect(a.provider).toContain("native:");
    expect(b.provider).toContain("claude-agent-sdk");
  });
});

describe("onFinish on every runtime", () => {
  /** Each runtime gives these answers in turn: the sensor below fails any answer with "draft". */
  const runtimes: Array<[string, (answers: string[]) => AgentRuntime]> = [
    ["native", (answers) => nativeRuntime(new MockProvider(answers.map((text) => ({ text }))))],
    ["claude-agent-sdk", (answers) => claudeAgentSdkRuntime({ queryFn: fakeClaude(answers).fn })],
    [
      "openai-agents",
      (answers) => {
        let i = 0;
        return openaiAgentsRuntime({ runFn: async () => ({ finalOutput: answers[i++], history: [], rawResponses: [{ usage: {} }] }) });
      },
    ],
  ];
  const noDraft: AgentConfig["sensors"] = [
    { name: "no-draft", kind: "computational", check: async ({ answer }) => ({ pass: !answer.includes("draft"), feedback: "Finish it." }) },
  ];

  it.each(runtimes)("%s: runs once, on the answer that passed, and can say the run doesn't count", async (_name, runtime) => {
    const seen: string[] = [];
    const a = agent({ sensors: noDraft, hooks: { onFinish: async (_ctx, answer) => (seen.push(answer), { counts: false }) } });
    const r = await runtime(["draft", "final"]).run({ agent: a, task: "x", runsDir: tmp() });
    expect(seen).toEqual(["final"]);
    expect(r).toMatchObject({ status: "completed", answer: "final", counts: false });
  });

  it.each(runtimes)("%s: does not run when the run fails", async (_name, runtime) => {
    let calls = 0;
    const a = agent({ sensors: noDraft, budgets: { maxVerifyRetries: 0 }, hooks: { onFinish: () => void calls++ } });
    const r = await runtime(["draft"]).run({ agent: a, task: "x", runsDir: tmp() });
    expect(r.status).toBe("failed_verification");
    expect(calls).toBe(0);
  });

  it.each(runtimes)("%s: a throw fails the run with its message and keeps the answer", async (_name, runtime) => {
    const a = agent({ sensors: [], hooks: { onFinish: () => Promise.reject(new Error("no such player")) } });
    const r = await runtime(["final"]).run({ agent: a, task: "x", runsDir: tmp() });
    expect(r).toMatchObject({ status: "error", reason: "no such player", answer: "final" });
    const events = readFileSync(r.traceFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.slice(-2)).toMatchObject([{ type: "error", message: "no such player" }, { type: "run_end", status: "error" }]);
  });

  /** Each runtime calls get_stat, then gives this answer. */
  const runtimesWithTool: Array<[string, (answer: string) => AgentRuntime]> = [
    ["native", (text) => nativeRuntime(new MockProvider([{ toolCalls: [{ name: "get_stat", input: { team: "Falcons" } }] }, { text }]))],
    ["claude-agent-sdk", (answer) => claudeAgentSdkRuntime({ queryFn: fakeClaude([answer]).fn })],
    [
      "openai-agents",
      (answer) =>
        openaiAgentsRuntime({
          runFn: async (_agent, _input, _opts, harness) => {
            await harness.callTool("get_stat", { team: "Falcons" });
            return { finalOutput: answer, history: [], rawResponses: [{ usage: {} }] };
          },
        }),
    ],
  ];
  const savedResult = (r: { traceFile: string }) => JSON.parse(readFileSync(join(dirname(r.traceFile), "result.json"), "utf8"));

  it.each(runtimesWithTool)("%s: the hook gets the tool records, so its output can hold filled claims", async (_name, runtime) => {
    const a = agent({
      sensors: [],
      hooks: {
        onFinish: async (_ctx, answer, toolRecords) => {
          const filled = await fillClaims(answer, toolRecords, {
            bind: (records) => records.filter((t) => t.name === "get_stat").map((t) => ({ id: "c1", count: t.input })),
            run: () => ({ matched: ["m1", "m2"], sample: ["m1", "m2", "m3"] }),
          });
          return { output: { text: filled.text }, counts: false };
        },
      },
    });
    const r = await runtime("They won {c1}.").run({ agent: a, task: "x", runsDir: tmp() });
    expect(r).toMatchObject({ status: "completed", answer: "They won {c1}.", output: { text: "They won 2 of 3." }, counts: false });
    expect(savedResult(r).output).toEqual({ text: "They won 2 of 3." });
  });

  const finishWith = (output: unknown) =>
    nativeRuntime(new MockProvider([{ text: "final" }])).run({ agent: agent({ sensors: [], hooks: { onFinish: () => ({ output, counts: false }) } }), task: "x", runsDir: tmp() });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  it.each([
    ["a cycle", cycle],
    ["a BigInt", { n: 1n }],
    ["a function", () => 1],
    ["a function inside it", { lines: [{ render: () => 1 }] }],
    ["a symbol", Symbol("s")],
    ["a Map", new Map([["went_b", 3]])],
    ["a Set inside it", { rounds: new Set(["r1"]) }],
    ["a toJSON that gives nothing", { toJSON: () => undefined }],
  ])("an output with %s fails the run and says how to fix it", async (_name, output) => {
    const r = await finishWith(output);
    expect(r).toMatchObject({ status: "error", answer: "final" });
    expect(r.reason).toMatch(/^onFinish returned an output that can't be written as JSON.*Return plain data/);
    expect(r.output).toBeUndefined();
    expect(r.counts).toBeUndefined();
    expect(savedResult(r)).toMatchObject({ status: "error", reason: r.reason });
  });

  it.each([[null], [0], [""], [false]])("keeps the output %j", async (output) => {
    const r = await finishWith(output);
    expect(r).toMatchObject({ status: "completed", output });
    expect(savedResult(r).output).toBe(output);
  });

  it("holds the output as its JSON, and has none when the hook leaves it undefined", async () => {
    expect((await finishWith({ at: new Date(0) })).output).toEqual({ at: "1970-01-01T00:00:00.000Z" });
    const none = await finishWith(undefined);
    expect(none).toMatchObject({ status: "completed", counts: false });
    expect(savedResult(none)).not.toHaveProperty("output");
  });

  it("a sub-agent that doesn't count leaves its parent's run alone", async () => {
    let subFinishes = 0;
    const child = agent({ name: "child", tools: [], sensors: [], hooks: { onFinish: () => (subFinishes++, { counts: false }) } });
    const ask = subagentTool({ name: "ask_child", description: "Asks the child agent a question.", agent: child });
    const provider = new MockProvider([{ toolCalls: [{ name: "ask_child", input: { task: "Find the win rate." } }] }, { text: "child answer" }, { text: "parent answer" }]);
    const r = await nativeRuntime(provider).run({ agent: agent({ tools: [ask], sensors: [] }), task: "x", runsDir: tmp() });
    expect(subFinishes).toBe(1);
    expect(r).toMatchObject({ status: "completed", answer: "parent answer" });
    expect(r.counts).toBeUndefined();
  });

  it("openai-agents: a run with no output has a blank answer", async () => {
    const r = await openaiAgentsRuntime({ runFn: async () => ({ finalOutput: undefined, history: [], rawResponses: [] }) }).run({ agent: agent({ sensors: [] }), task: "x", runsDir: tmp() });
    expect(r.answer).toBe("");
  });
});
