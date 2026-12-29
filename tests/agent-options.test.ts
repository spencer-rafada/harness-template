/** The optional agent settings: the text the model reads, the spend warning, and an answer at a limit. */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MockProvider, defineTool, requirePattern, runAgent, type AgentConfig, type ModelProvider } from "../src/index.js";
import { claudeAgentSdkRuntime, type ClaudeQueryFn } from "../src/runtimes/claude-agent-sdk.js";
import { openaiAgentsRuntime, type OpenAIRunFn } from "../src/runtimes/openai-agents.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-opt-"));
const TASK = JSON.stringify({ ticket: "T-1234", question: "What changed?" });
const question = (task: string) => (JSON.parse(task) as { question: string }).question;

const echo = defineTool({
  name: "echo",
  description: "Echo text",
  input: z.object({ text: z.string() }),
  readOnly: true,
  async run({ text }) {
    return text;
  },
});
const agent = (over: Partial<AgentConfig> = {}): AgentConfig => ({ name: "opt", instructions: "Test agent.", tools: [echo], sensors: [], ...over });
const call = (text: string) => ({ toolCalls: [{ name: "echo", input: { text } }] });
const textOf = (p: MockProvider) => JSON.stringify(p.requests);
const events = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("modelTask", () => {
  it("gives the model its text, and hooks, sensors, the trace and the state the task", async () => {
    const provider = new MockProvider([call("a"), { text: "done" }]);
    const seen: string[] = [];
    const runsDir = tmp();
    const r = await runAgent({
      provider,
      runsDir,
      task: TASK,
      agent: agent({
        modelTask: question,
        hooks: { onStart: ({ task }) => void seen.push(task), onFinish: ({ task }) => void seen.push(task) },
        sensors: [{ name: "s", kind: "computational", check: async ({ task }) => (seen.push(task), { pass: true }) }],
      }),
    });
    expect(r.status).toBe("completed");
    expect(provider.requests[0]!.messages[0]!.content[0]).toEqual({ type: "text", text: "What changed?" });
    expect(textOf(provider)).not.toContain("T-1234");
    expect(seen).toEqual([TASK, TASK, TASK]);
    expect(events(r.traceFile)[0]!.task).toBe(TASK);
    expect(JSON.parse(readFileSync(join(runsDir, r.runId, "state.json"), "utf8")).task).toBe(TASK);
  });

  it("holds in a resumed run, also one saved before the agent set it", async () => {
    for (const before of [{ modelTask: question }, {}]) {
      for (const compacted of [false, true]) {
        const runsDir = tmp();
        const first = await runAgent({ provider: new MockProvider([call("a")]), runsDir, task: TASK, agent: agent({ ...before, budgets: { maxSteps: 1 } }) });
        if (compacted) {
          const file = join(runsDir, first.runId, "state.json");
          const state = JSON.parse(readFileSync(file, "utf8"));
          state.messages[0].content[0].text += "\n\n[Harness] Earlier work was compacted.";
          writeFileSync(file, JSON.stringify(state));
        }
        const provider = new MockProvider([{ text: "done" }]);
        await runAgent({ provider, runsDir, resume: first.runId, agent: agent({ modelTask: question }) });
        expect(textOf(provider)).toContain("What changed?");
        expect(textOf(provider)).not.toContain("T-1234");
        expect(textOf(provider).includes("Earlier work was compacted")).toBe(compacted);
      }
    }
  });

  it("keeps the run's own files, which hold the task, from read_artifact", async () => {
    const read = (path: string) => ({ toolCalls: [{ name: "read_artifact", input: { path } }] });
    for (const path of ["state.json", "trace.jsonl", "artifacts/../state.json"]) {
      const provider = new MockProvider([call("a"), read(path), { text: "done" }]);
      const r = await runAgent({ provider, runsDir: tmp(), task: TASK, agent: agent({ modelTask: question }) });
      expect(r.toolRecords[1]).toMatchObject({ isError: true });
      expect(textOf(provider)).not.toContain("T-1234");
    }
    const big = new MockProvider((req, turn) => {
      const saved = /artifacts\/[\w-]+\.txt/.exec(JSON.stringify(req.messages))?.[0];
      return turn === 0 ? call("x".repeat(9_000)) : turn === 1 ? read(saved!) : { text: "done" };
    });
    expect((await runAgent({ provider: big, runsDir: tmp(), task: TASK, agent: agent({ modelTask: question }) })).toolRecords[1]!.isError).toBe(false);
    const plain = new MockProvider([call("a"), read("state.json"), { text: "done" }]);
    expect((await runAgent({ provider: plain, runsDir: tmp(), task: TASK, agent: agent() })).toolRecords[1]!.isError).toBe(false);
  });

  it("swaps the whole of what was shown before, whichever text opens with the other", async () => {
    const TWO = "Question?\nHIDDEN-1";
    const [longer, firstLine] = [(task: string) => `${task}\nBe brief.`, (task: string) => task.split("\n")[0]!];
    for (const [before, now, shown] of [
      [longer, longer, `${TWO}\nBe brief.`],
      [undefined, firstLine, "Question?"],
      [longer, firstLine, "Question?"],
      [firstLine, undefined, TWO],
    ] as const) {
      const runsDir = tmp();
      const with_ = (modelTask?: (task: string) => string) => agent({ ...(modelTask ? { modelTask } : {}), budgets: { maxSteps: 1 } });
      const first = await runAgent({ provider: new MockProvider([call("a")]), runsDir, task: TWO, agent: with_(before) });
      for (let i = 0; i < 2; i++) {
        const provider = new MockProvider([call(String(i))]);
        await runAgent({ provider, runsDir, resume: first.runId, agent: with_(now) });
        expect(provider.requests[0]!.messages[0]!.content[0]).toEqual({ type: "text", text: shown });
      }
    }
  });

  it("holds on the SDK runtimes", async () => {
    const prompts: unknown[] = [];
    const claude: ClaudeQueryFn = async function* (params) {
      prompts.push(params.prompt);
      yield { type: "result", subtype: "success", result: "ok", session_id: "s", total_cost_usd: 0, usage: {} };
    };
    const openai: OpenAIRunFn = async (_agent, input) => (prompts.push(input), { finalOutput: "ok", rawResponses: [], history: [] });
    for (const rt of [claudeAgentSdkRuntime({ queryFn: claude }), openaiAgentsRuntime({ runFn: openai })]) await rt.run({ agent: agent({ modelTask: question }), task: TASK, runsDir: tmp() });
    expect(prompts).toEqual(["What changed?", "What changed?"]);
  });

  it("ends the run before the model is called when it throws", async () => {
    const provider = new MockProvider([{ text: "done" }]);
    const r = await runAgent({ provider, runsDir: tmp(), task: "not JSON", agent: agent({ modelTask: question }) });
    expect(r.status).toBe("error");
    expect(provider.requests).toHaveLength(0);
  });
});

describe("warnAtSpendFraction", () => {
  const WARNED = "Stop exploring";
  /** Each call reports 100 tokens in and 20 out: $0.0003 at $1 and $10 per million. */
  const run = async (budgets: AgentConfig["budgets"], priced = true) => {
    const provider = new MockProvider((_r, turn) => (turn < 4 ? call(String(turn)) : { text: "done" }));
    const r = await runAgent({ provider, runsDir: tmp(), task: "x", agent: agent({ budgets }), ...(priced ? { pricing: { inputPerMTok: 1, outputPerMTok: 10 } } : {}) });
    const at = provider.requests.findIndex((q) => JSON.stringify(q.messages).includes(WARNED));
    return { r, at, warnings: events(r.traceFile).filter((e) => e.type === "budget_warning"), last: JSON.stringify(provider.requests.at(-1)!.messages) };
  };

  it("warns once by cost", async () => {
    const { r, at, warnings, last } = await run({ maxCostUsd: 0.0016, warnAtSpendFraction: 0.5 });
    expect(r.status).toBe("completed");
    expect(at).toBe(3);
    expect(warnings).toHaveLength(1);
    expect(last).toContain("56% of your cost limit");
  });

  it("warns once by input tokens, with or without prices", async () => {
    for (const priced of [true, false]) {
      const { at, warnings, last } = await run({ maxInputTokens: 600, warnAtSpendFraction: 0.5 }, priced);
      expect(at).toBe(3);
      expect(warnings).toHaveLength(1);
      expect(last).toContain("50% of your input tokens");
    }
  });

  it("works with the warning by steps and time off", async () => {
    expect((await run({ maxInputTokens: 600, warnAtSpendFraction: 0.5, warnAtFraction: 0 })).at).toBe(3);
  });

  it("is off by default", async () => {
    expect((await run({ maxCostUsd: 0.0016, maxInputTokens: 600 })).warnings).toEqual([]);
  });
});

describe("onLimit", () => {
  const looping = () => new MockProvider((_r, turn) => ({ ...call(String(turn)), text: `note ${turn}` }));
  const at = (over: Partial<AgentConfig>) => agent({ budgets: { maxSteps: 2 }, ...over });

  it("answers in place of a run that reached a limit, and onFinish sees that answer", async () => {
    const given: unknown[] = [];
    const r = await runAgent({
      provider: looping(),
      runsDir: tmp(),
      task: "x",
      agent: at({
        hooks: {
          onLimit: (_ctx, lastText, records) => (given.push(lastText, records.length), "from what it has"),
          onFinish: (_ctx, answer) => ({ output: { answer }, counts: true }),
        },
      }),
    });
    expect(given).toEqual(["note 1", 2]);
    expect(r).toMatchObject({ status: "completed", answer: "from what it has", output: { answer: "from what it has" }, counts: true, reason: "max steps (2)" });
    expect(events(r.traceFile).map((e) => e.type)).toContain("budget_exceeded");
  });

  it("is called for every limit", async () => {
    const slow: ModelProvider = { id: "mock:slow", complete: () => new Promise(() => {}) };
    const priced = { pricing: { inputPerMTok: 1, outputPerMTok: 10 } };
    const hooks = { onLimit: () => "ok" };
    for (const [budgets, provider] of [
      [{ maxCostUsd: 0.0001 }, looping()],
      [{ maxInputTokens: 100 }, looping()],
      [{ maxOutputTokens: 20 }, looping()],
      [{ maxWallClockMs: 30 }, slow],
    ] as const) {
      expect(await runAgent({ provider, runsDir: tmp(), task: "x", agent: agent({ budgets, hooks }), ...priced })).toMatchObject({ status: "completed", answer: "ok" });
    }
  });

  it("holds its answer to beforeFinish and the sensors", async () => {
    const needsN = requirePattern("n", /n=\d+/, "add n");
    const run = (text: string, over: Partial<AgentConfig> = {}) => runAgent({ provider: looping(), runsDir: tmp(), task: "x", agent: at({ sensors: [needsN], hooks: { onLimit: () => text }, ...over }) });
    expect((await run("n=4")).status).toBe("completed");
    expect(await run("no number")).toMatchObject({ status: "budget_exceeded", answer: "note 1", reason: "max steps (2)" });
    expect((await run("n=4", { hooks: { onLimit: () => "n=4", beforeFinish: () => "not yet" } })).status).toBe("budget_exceeded");
  });

  it("leaves the run as budget_exceeded when it gives nothing or throws", async () => {
    let finished = 0;
    for (const onLimit of [() => undefined, () => "  ", () => { throw new Error("broken"); }]) {
      const r = await runAgent({ provider: looping(), runsDir: tmp(), task: "x", agent: at({ hooks: { onLimit, onFinish: () => void finished++ } }) });
      expect(r).toMatchObject({ status: "budget_exceeded", reason: "max steps (2)" });
      expect(r.output).toBeUndefined();
    }
    expect(finished).toBe(0);
  });

  it("isn't called for a run that completes, fails or is aborted", async () => {
    let called = 0;
    const hooks = { onLimit: () => (called++, "no") };
    await runAgent({ provider: new MockProvider([{ text: "done" }]), runsDir: tmp(), task: "x", agent: agent({ hooks }) });
    await runAgent({ provider: { id: "mock:bad", complete: async () => { throw new Error("down"); } }, runsDir: tmp(), task: "x", agent: agent({ hooks }) });
    await runAgent({ provider: looping(), runsDir: tmp(), task: "x", agent: agent({ hooks }), signal: AbortSignal.abort() });
    expect(called).toBe(0);
  });

  it("isn't called when the caller stops a run in its last allowed step", async () => {
    let called = 0;
    const caller = new AbortController();
    const stop = defineTool({ name: "echo", description: "Stops the run", input: z.object({ text: z.string() }), readOnly: true, run: async () => (caller.abort(), "ok") });
    const r = await runAgent({ provider: looping(), runsDir: tmp(), task: "x", agent: agent({ tools: [stop], budgets: { maxSteps: 1 }, hooks: { onLimit: () => (called++, "no") } }), signal: caller.signal });
    expect(r).toMatchObject({ status: "budget_exceeded", steps: 1 });
    expect(called).toBe(0);
  });

  it("isn't called when the caller stops an SDK run", async () => {
    const hooks = { onLimit: () => "no" };
    const stopped = async (): Promise<never> => { throw new Error("aborted"); };
    const claude: ClaudeQueryFn = async function* () { await stopped(); };
    for (const make of [() => claudeAgentSdkRuntime({ queryFn: claude }), () => openaiAgentsRuntime({ runFn: stopped })]) {
      const caller = new AbortController();
      const onStart = () => caller.abort();
      expect((await make().run({ agent: agent({ hooks: { ...hooks, onStart } }), task: "x", runsDir: tmp(), signal: caller.signal })).status).toBe("budget_exceeded");
    }
  });

  it("works on the SDK runtimes", async () => {
    const claude: ClaudeQueryFn = async function* () {
      yield { type: "result", subtype: "error_max_budget_usd", session_id: "s", total_cost_usd: 0, usage: {} };
    };
    const { MaxTurnsExceededError } = await import("@openai/agents");
    const openai: OpenAIRunFn = async () => { throw new MaxTurnsExceededError("max turns"); };
    for (const rt of [claudeAgentSdkRuntime({ queryFn: claude }), openaiAgentsRuntime({ runFn: openai })]) {
      expect(await rt.run({ agent: agent({ hooks: { onLimit: () => "ok" } }), task: "x", runsDir: tmp() })).toMatchObject({ status: "completed", answer: "ok" });
    }
  });
});

describe("an agent that sets none of them", () => {
  it("sends the task itself, gets no spend warning, and ends as budget_exceeded", async () => {
    const provider = new MockProvider((_r, turn) => call(String(turn)));
    const r = await runAgent({ provider, runsDir: tmp(), task: TASK, agent: agent({ budgets: { maxInputTokens: 400, maxSteps: 50 } }) });
    expect(provider.requests[0]!.messages).toEqual([{ role: "user", content: [{ type: "text", text: TASK }] }]);
    expect(textOf(provider)).not.toContain("[Harness]");
    expect(r).toMatchObject({ status: "budget_exceeded", answer: "", reason: "max input tokens (400)" });
  });
});
