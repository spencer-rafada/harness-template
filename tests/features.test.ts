import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  LocalProcessSandbox,
  MockProvider,
  analyze,
  askFor,
  codeExecTool,
  defineTool,
  lintDomain,
  llmJudge,
  loadTraces,
  pipeline,
  proposeImprovements,
  ralphLoop,
  requirePattern,
  runAgent,
  runEvals,
  staticApprover,
  subagentTool,
  type CompletionRequest,
  type DomainConfig,
  type ModelProvider,
  type ToolResultPart,
} from "../src/index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-feat-"));

const echo = defineTool({
  name: "echo",
  description: "Echo the given text back unchanged.",
  input: z.object({ text: z.string() }),
  readOnly: true,
  async run({ text }) {
    return text;
  },
});

const sleep = (ms: number, readOnly = true) =>
  defineTool({
    name: readOnly ? "slow_read" : "slow_write",
    description: "Waits, then returns ok.",
    input: z.object({ id: z.number() }),
    readOnly,
    async run() {
      await new Promise((r) => setTimeout(r, ms));
      return "ok";
    },
  });

const deploy = defineTool({
  name: "deploy",
  description: "Deploys the app.",
  input: z.object({ env: z.string() }),
  async run({ env }) {
    return `deployed to ${env}`;
  },
});

const domain = (over: Partial<DomainConfig> = {}): DomainConfig => ({
  name: "feat",
  instructions: "Test domain.",
  tools: [echo],
  sensors: [],
  ...over,
});

const lastResults = (p: MockProvider, i = -1): ToolResultPart[] =>
  p.requests.at(i)!.messages.at(-1)!.content.filter((c): c is ToolResultPart => c.type === "tool_result");
const allText = (req: CompletionRequest) => JSON.stringify(req.messages);

describe("hooks", () => {
  it("onStart adds context, afterTool appends notes, beforeFinish can send the agent back", async () => {
    let finishes = 0;
    const provider = new MockProvider([
      { toolCalls: [{ name: "echo", input: { text: "hi" } }] },
      { text: "first answer" },
      { text: "second answer" },
    ]);
    const r = await runAgent({
      provider,
      runsDir: tmp(),
      task: "x",
      domain: domain({
        hooks: {
          onStart: () => "Data refreshed 5 minutes ago.",
          afterTool: (_c, rec) => (rec.name === "echo" ? "[note] echo is fast" : undefined),
          beforeFinish: () => (finishes++ === 0 ? "Double-check the result." : undefined),
        },
      }),
    });
    expect(provider.requests[0]!.messages[0]!.content.map((c: any) => c.text).join()).toContain("Data refreshed");
    expect(lastResults(provider, 1)[0]!.output).toContain("[note] echo is fast");
    expect(allText(provider.requests[2]!)).toContain("Double-check the result.");
    expect(r.status).toBe("completed");
    expect(r.answer).toBe("second answer");
  });
});

describe("budgets and loops", () => {
  it("warns before the step budget runs out", async () => {
    const provider = new MockProvider((_r, t) => (t < 3 ? { toolCalls: [{ name: "echo", input: { text: String(t) } }] } : { text: "done" }));
    await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ budgets: { maxSteps: 4, warnAtFraction: 0.75 } }) });
    expect(allText(provider.requests.at(-1)!)).toContain("Stop exploring");
  });

  it("times out slow tools with a teaching error", async () => {
    const provider = new MockProvider([{ toolCalls: [{ name: "slow_read", input: { id: 1 } }] }, { text: "done" }]);
    const r = await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ tools: [sleep(500)], budgets: { toolTimeoutMs: 50 } }) });
    expect(r.toolRecords[0]!.isError).toBe(true);
    expect(r.toolRecords[0]!.output).toContain("timed out");
  });

  it("detects the same tool called too often with different inputs", async () => {
    const provider = new MockProvider((_r, t) => (t < 4 ? { toolCalls: [{ name: "echo", input: { text: `v${t}` } }] } : { text: "done" }));
    await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ budgets: { maxCallsPerTool: 4 } }) });
    expect(lastResults(provider)[0]!.output).toContain("Step back");
  });

  it("runs read-only tool calls in parallel", async () => {
    const provider = new MockProvider([
      { toolCalls: [1, 2, 3, 4].map((id) => ({ name: "slow_read", input: { id } })) },
      { text: "done" },
    ]);
    const r = await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ tools: [sleep(150)] }) });
    expect(r.durationMs).toBeLessThan(450);
  });
});

describe("approvals", () => {
  const policy = askFor([{ tool: "deploy", pattern: /prod/, reason: "Deploying to production" }]);
  const run = (approver?: ReturnType<typeof staticApprover>) => {
    const provider = new MockProvider([{ toolCalls: [{ name: "deploy", input: { env: "prod" } }] }, { text: "done" }]);
    return runAgent({ provider, runsDir: tmp(), task: "x", approver, domain: domain({ tools: [deploy], policy }) });
  };

  it("runs the action when a human approves", async () => {
    expect((await run(staticApprover(true))).toolRecords[0]!.output).toBe("deployed to prod");
  });

  it("blocks it when rejected or when no approver exists", async () => {
    expect((await run(staticApprover(false))).toolRecords[0]!.output).toContain("did not approve");
    expect((await run()).toolRecords[0]!.output).toContain("no approver");
  });
});

describe("planning (sprint contract)", () => {
  it("requires a plan first and passes criteria to the judge", async () => {
    const judge = new MockProvider([{ text: '{"pass": true, "feedback": ""}' }]);
    const provider = new MockProvider([
      { toolCalls: [{ name: "echo", input: { text: "too early" } }] },
      { toolCalls: [{ name: "update_plan", input: { steps: [{ step: "echo", status: "doing" }], acceptanceCriteria: ["Says hello"] } }] },
      { toolCalls: [{ name: "echo", input: { text: "hello" } }] },
      { text: "hello" },
    ]);
    const r = await runAgent({
      provider,
      runsDir: tmp(),
      task: "say hello",
      domain: domain({ planning: "required", sensors: [llmJudge({ judge, rubric: "Follows the plan" })] }),
    });
    expect(r.toolRecords[0]!.output).toContain("call update_plan");
    expect(r.plan?.acceptanceCriteria).toEqual(["Says hello"]);
    expect(allText(judge.requests[0]!)).toContain("Says hello");
    expect(existsSync(join(r.traceFile, "..", "plan.json"))).toBe(true);
    expect(r.status).toBe("completed");
  });
});

describe("compaction, resume, routing", () => {
  it("compacts long contexts and saves the transcript", async () => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "big",
      async complete(req) {
        if (req.tools.length === 0) return { content: [{ type: "text", text: "SUMMARY: echoed a lot" }], stopReason: "end", usage: { inputTokens: 10, outputTokens: 10 } };
        turn++;
        if (turn < 8) return { content: [{ type: "tool_call", id: `c${turn}`, name: "echo", input: { text: `t${turn}` } }], stopReason: "tool_use", usage: { inputTokens: 50_000 * turn, outputTokens: 10 } };
        return { content: [{ type: "text", text: JSON.stringify(req.messages).includes("SUMMARY") ? "compacted" : "not compacted" }], stopReason: "end", usage: { inputTokens: 10, outputTokens: 10 } };
      },
    };
    const r = await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ budgets: { compactAtInputTokens: 120_000, compactKeepRecent: 4, maxInputTokens: 10_000_000 } }) });
    expect(r.answer).toBe("compacted");
    expect(readFileSync(r.traceFile, "utf8")).toContain('"type":"compacted"');
  });

  it("resumes a run that ran out of budget", async () => {
    const runsDir = tmp();
    const first = await runAgent({
      provider: new MockProvider([{ toolCalls: [{ name: "echo", input: { text: "a" } }] }]),
      runsDir,
      task: "x",
      domain: domain({ budgets: { maxSteps: 1 } }),
    });
    expect(first.status).toBe("budget_exceeded");
    const second = new MockProvider([{ text: "finished" }]);
    const r = await runAgent({ provider: second, runsDir, resume: first.runId, domain: domain() });
    expect(r.status).toBe("completed");
    expect(allText(second.requests[0]!)).toContain("resumed");
  });

  it("routes the first step and rethinks to the planning model", async () => {
    const plan = new MockProvider([{ toolCalls: [{ name: "echo", input: { text: "1" } }] }, { text: "n=1 fixed" }]);
    const act = new MockProvider([{ text: "no sample size" }]);
    const r = await runAgent({
      provider: act,
      routing: { plan },
      runsDir: tmp(),
      task: "x",
      domain: domain({ sensors: [requirePattern("n", /n=\d/, "add n=")] }),
    });
    expect(plan.requests).toHaveLength(2);
    expect(act.requests).toHaveLength(1);
    expect(r.status).toBe("completed");
  });
});

describe("patterns", () => {
  it("ralphLoop reruns in a fresh context until done, with a handoff", async () => {
    let n = 0;
    const provider = new MockProvider(() => ({ text: `progress ${++n}` }));
    const r = await ralphLoop({
      provider,
      runsDir: tmp(),
      domain: domain(),
      task: "build it",
      maxIterations: 5,
      isDone: (last) => last.answer === "progress 3",
    });
    expect(r.done).toBe(true);
    expect(r.iterations).toHaveLength(3);
    expect(provider.requests[2]!.messages).toHaveLength(1);
    expect(allText(provider.requests[2]!)).toContain("progress 2");
  });

  it("pipeline mixes code, agent, and check steps with a capped retry", async () => {
    let fixes = 0;
    const provider = new MockProvider(() => ({ text: `fix ${++fixes}` }));
    const r = await pipeline({
      provider,
      runOptions: { runsDir: tmp() },
      initial: { value: 1 },
      steps: [
        { kind: "code", name: "lint", run: (s) => ({ linted: true, value: (s.value as number) + 1 }) },
        { kind: "agent", name: "fix", domain: domain(), task: (s) => `fix ${s.lastProblem ?? "it"}` },
        { kind: "check", name: "tests", run: (s) => (s.fix === "fix 2" ? undefined : "tests fail"), retryFrom: "fix", maxRetries: 2 },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.state.value).toBe(2);
    expect(r.runs).toHaveLength(2);
  });

  it("sub-agents return a short answer and respect the depth limit", async () => {
    const child = domain({ name: "child" });
    const sub = subagentTool({ name: "research", description: "Researches a question.", domain: child });
    const provider = new MockProvider((req) =>
      req.tools.some((t) => t.name === "research") && !JSON.stringify(req.messages).includes("tool_result")
        ? { toolCalls: [{ name: "research", input: { task: "Find the answer to the question" } }] }
        : { text: "child answer" },
    );
    const r = await runAgent({ provider, runsDir: tmp(), task: "x", domain: domain({ tools: [sub] }) });
    expect(JSON.parse(r.toolRecords[0]!.output).answer).toBe("child answer");
  });
});

describe("code execution", () => {
  const tool = codeExecTool({ sandbox: new LocalProcessSandbox(), languages: ["javascript"], timeoutMs: 500 });
  const ctx = { runId: "t", runDir: tmp() };

  it("runs code and returns stdout", async () => {
    expect(await tool.run({ language: "javascript", code: "console.log(6*7)" }, ctx)).toContain("42");
  });

  it("returns errors and timeouts the agent can act on", async () => {
    const err = (await tool.run({ language: "javascript", code: "throw new Error('boom')" }, ctx)) as any;
    expect(err.isError).toBe(true);
    expect(err.output).toContain("fix the code");
    const slow = (await tool.run({ language: "javascript", code: "while(true){}" }, ctx)) as any;
    expect(slow.output).toContain("Timed out");
  });
});

describe("evals, analysis, improvement, lint", () => {
  it("repeats cases, checks trajectories, supports ablation, and reports totals", async () => {
    const dir = tmp();
    const evalsFile = join(dir, "cases.json");
    writeFileSync(
      evalsFile,
      JSON.stringify([
        {
          id: "c1",
          task: "echo",
          checks: [
            { type: "tool_order", names: ["echo", "echo"] },
            { type: "no_tool_errors" },
            { type: "max_tool_calls", value: 2 },
            { type: "contains", value: "done" },
          ],
        },
      ]),
    );
    const provider = new MockProvider((_r, t) => (t % 3 < 2 ? { toolCalls: [{ name: "echo", input: { text: `x${t}` } }] } : { text: "done" }));
    const d = domain({ evalsFile, sensors: [requirePattern("never", /zzz/, "x")] });
    const report = await runEvals({ provider, domain: d, runsDir: dir, repeat: 2, without: ["sensor:never"], quiet: true });
    expect(report.cases[0]!.trials).toHaveLength(2);
    expect(report.passRate).toBe(1);
    expect(report.ablation).toEqual(["sensor:never"]);
    expect(report.totals.trials).toBe(2);
  });

  it("analyzes traces and writes improvement proposals", async () => {
    const runsDir = tmp();
    const d = domain({ sensors: [requirePattern("n", /n=\d/, "add n=")], budgets: { maxVerifyRetries: 0 } });
    await runAgent({ provider: new MockProvider([{ text: "no n" }]), runsDir, task: "a", domain: d });
    await runAgent({ provider: new MockProvider([{ text: "n=3" }]), runsDir, task: "b", domain: d });
    const a = analyze(loadTraces(runsDir));
    expect(a.runs).toBe(2);
    expect(a.failureCauses[0]!.cause).toContain("checks failed: n");
    expect(a.sensors[0]).toMatchObject({ name: "n", checks: 2, fails: 1 });

    const improver = new MockProvider([{ text: "## Proposal 1: Tell the agent to state n" }]);
    const file = await proposeImprovements({ provider: improver, domain: d, analysis: a, runsDir });
    expect(readFileSync(file, "utf8")).toContain("Proposal 1");
  });

  it("lints the harness", () => {
    const bad = domain({ instructions: "TODO\n".repeat(70), tools: [defineTool({ name: "BadName", description: "short", input: z.object({}), async run() { return ""; } })] });
    const issues = lintDomain(bad);
    const text = issues.map((i) => `${i.level}:${i.message}`).join("\n");
    expect(text).toContain("error:instructions are 70 lines");
    expect(text).toContain("description too short");
    expect(text).toContain("no sensors");
    expect(text).toContain("no evals file");
  });
});
