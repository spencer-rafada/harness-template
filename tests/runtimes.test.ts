import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  MockProvider,
  askFor,
  defineTool,
  groundedNumbers,
  nativeRuntime,
  runEvals,
  staticApprover,
  type AgentConfig,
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
    yield { type: "assistant", message: { content: [{ type: "text", text: answers[i] }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 }, stop_reason: "end_turn" } };
    yield { type: "result", subtype: "success", result: answers[i], session_id: "sess-1", total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 } };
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
    expect(r.cacheHitRate).toBeCloseTo(50 / 150);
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
