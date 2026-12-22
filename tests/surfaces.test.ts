import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_BUDGETS, MockProvider, askFor, defineTool, fillClaims, nativeRuntime, type AgentConfig, type AgentRuntime, type Budgets, type RunResult } from "../src/index.js";
import { jsonLogExporter } from "../src/observe/exporters.js";
import { RunManager, capBudgets, type RunManagerOptions } from "../surfaces/core/run-manager.js";
import { runCapsFromEnv } from "../surfaces/core/setup.js";
import { createHttpApp } from "../surfaces/http/app.js";
import { createMcpServer } from "../surfaces/mcp/server.js";
import { claudeAgentSdkRuntime, type ClaudeQueryFn } from "../src/runtimes/claude-agent-sdk.js";
import { setupRun } from "../src/runtimes/common.js";
import { openaiAgentsRuntime } from "../src/runtimes/openai-agents.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-surf-"));

const refund = defineTool({
  name: "issue_refund",
  description: "Issues a refund to the customer for an order.",
  input: z.object({ orderId: z.string() }),
  async run({ orderId }) {
    return `refunded ${orderId}`;
  },
});

const support: AgentConfig = {
  name: "support",
  description: "Handles customer refund requests.",
  instructions: "Help with refunds.",
  tools: [refund],
  sensors: [],
  policy: askFor([{ tool: "issue_refund", reason: "Moves money" }]),
};

function manager(script: ConstructorParameters<typeof MockProvider>[0], extra: Partial<ConstructorParameters<typeof RunManager>[0]> = {}) {
  return new RunManager({
    agents: { support },
    runtimeFor: () => nativeRuntime(new MockProvider(script)),
    runsDir: tmp(),
    ...extra,
  });
}

const refundScript = [{ toolCalls: [{ name: "issue_refund", input: { orderId: "A1" } }] }, { text: "Done." }];

describe("RunManager", () => {
  it("streams events and turns 'ask' policies into approvals a surface resolves", async () => {
    const m = manager(refundScript);
    const { runId, done } = await m.start({ agent: "support", task: "Refund order A1" });
    const events: any[] = [];
    m.subscribe(runId, (e) => {
      events.push(e);
      if (e.type === "approval_requested") m.resolveApproval(runId, String(e.approvalId), true, "ok");
    });
    const r = await done;
    expect(r.toolRecords[0]!.output).toBe("refunded A1");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["run_start", "approval_requested", "approval_resolved", "tool_call", "run_end", "run_finished"]));
    expect(m.get(runId)!.status).toBe("completed");
  });

  it("rejects approvals nobody answers before the timeout", async () => {
    const m = manager(refundScript, { approvalTimeoutMs: 20 });
    const { done } = await m.start({ agent: "support", task: "Refund order A1" });
    expect((await done).toolRecords[0]!.output).toContain("did not approve");
  });

  it("caps budgets: requests can lower them, never raise them", () => {
    expect(capBudgets({ maxSteps: 50, maxCostUsd: 0.1 }, { maxSteps: 10, maxCostUsd: 1 })).toEqual({ maxSteps: 10, maxCostUsd: 0.1 });
    expect(capBudgets({}, { maxCostUsd: 1 })).toEqual({ maxCostUsd: 1 });
  });

  it("feeds every event to exporters", async () => {
    const lines: string[] = [];
    const m = manager([{ text: "hi" }], { onEvent: jsonLogExporter((l) => lines.push(l)) });
    await (await m.start({ agent: "support", task: "hello" })).done;
    expect(lines.some((l) => JSON.parse(l).type === "run_end")).toBe(true);
    expect(JSON.parse(lines[0]!).runId).toBeTruthy();
  });
});

describe("limits per run", () => {
  // Made-up prices. MockProvider reports 100 input and 20 output tokens a call, so each call costs $0.12.
  const pricing = { inputPerMTok: 1000, outputPerMTok: 1000 };
  type Limits = Partial<Budgets>;

  /** The budgets a run ends up with, after the runtime adds the agent's own and the defaults. */
  async function effective({ agent, request, server }: { agent?: Limits; request?: Limits; server?: Limits }): Promise<Budgets> {
    let seen: Budgets | undefined;
    const run = vi.fn<AgentRuntime["run"]>(async (o) => {
      seen = setupRun(o).budgets;
      throw new Error("the budgets are all this test needs");
    });
    const m = manager([], { agents: { support: { ...support, budgets: agent } }, caps: server, pricing, runtimeFor: () => ({ id: "native:x", run }) });
    await (await m.start({ agent: "support", task: "x", budgets: request })).done;
    return seen!;
  }

  describe.each([
    { key: "maxCostUsd", low: 0.1, mid: 0.2, high: 0.5 },
    { key: "maxSteps", low: 10, mid: 15, high: 100 },
    { key: "maxWallClockMs", low: 1000, mid: 2000, high: 900_000 },
  ] as const)("$key", ({ key, low, mid, high }) => {
    it.each([
      ["the agent's, below the request's and the server's", { agent: low, request: mid, server: high }],
      ["the agent's, below the request's", { agent: low, request: high }],
      ["the agent's, below the server's", { agent: low, server: high }],
      ["the request's, below the server's and the agent's", { agent: high, request: low, server: mid }],
      ["the server's, below the agent's and the request's", { agent: mid, request: high, server: low }],
      ["the server's, when nothing else is set", { server: low }],
    ])("is the lowest: %s", async (_, from) => {
      const limits = Object.fromEntries(Object.entries(from).map(([source, value]) => [source, { [key]: value }]));
      expect((await effective(limits))[key]).toBe(low);
    });

    it("keeps the agent's when the request has the key without a value", async () => {
      expect((await effective({ agent: { [key]: low }, request: { [key]: undefined } }))[key]).toBe(low);
    });

    it("keeps a request above the default when the agent sets none", async () => {
      expect((await effective({ request: { [key]: high } }))[key]).toBe(high);
      expect((await effective({ request: { [key]: high }, server: { [key]: high * 2 } }))[key]).toBe(high);
    });
  });

  it.each(["maxSteps", "maxWallClockMs"] as const)("a server value above the default doesn't raise %s", async (key) => {
    const usual = DEFAULT_BUDGETS[key];
    expect((await effective({ server: { [key]: usual * 2 } }))[key]).toBe(usual);
    expect((await effective({ request: { [key]: undefined }, server: { [key]: usual * 2 } }))[key]).toBe(usual);
  });

  it("has the defaults and no cost cap when nothing is set", async () => {
    expect(await effective({})).toStrictEqual(DEFAULT_BUDGETS);
  });

  it("a server value for another budget doesn't raise the agent's", async () => {
    const server = { maxInputTokens: 9000 };
    expect((await effective({ agent: { maxInputTokens: 5000 }, server })).maxInputTokens).toBe(5000);
    expect((await effective({ server })).maxInputTokens).toBe(9000);
  });

  it("passes a request's other budgets through", async () => {
    const other = { warnAtFraction: 0.9, maxVerifyRetries: 5 };
    expect(await effective({ agent: { warnAtFraction: 0, maxVerifyRetries: 1 }, request: other })).toMatchObject(other);
  });

  it.each([
    ["longer than HARNESS_MAX_SECONDS_PER_RUN gets the server's limit", 600_000, 60_000],
    ["shorter than HARNESS_MAX_SECONDS_PER_RUN keeps its own", 30_000, 30_000],
  ])("a request %s", async (_, maxWallClockMs, expected) => {
    const server = runCapsFromEnv({ HARNESS_MAX_SECONDS_PER_RUN: "60" });
    expect((await effective({ request: { maxWallClockMs }, server })).maxWallClockMs).toBe(expected);
  });

  it.each<[string, Limits, Limits, string]>([
    ["steps", { maxSteps: 1 }, { maxSteps: 50 }, "max steps (1)"],
    ["cost", { maxCostUsd: 0.1 }, { maxCostUsd: 50 }, "max cost ($0.1)"],
    ["time", { maxWallClockMs: 20 }, { maxWallClockMs: 60_000 }, "max time (20ms)"],
  ])("a native run stops at the agent's lower limit on %s", async (_, own, higher, reason) => {
    const wait = defineTool({
      name: "wait",
      description: "Waits a moment before it answers.",
      input: z.object({}),
      readOnly: true,
      async run() {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return "waited";
      },
    });
    const waiter: AgentConfig = { name: "waiter", instructions: "Wait.", tools: [wait], sensors: [], budgets: own };
    const m = manager([{ toolCalls: [{ name: "wait", input: {} }] }, { text: "Done." }], { agents: { waiter }, caps: higher, pricing });
    const result = await (await m.start({ agent: "waiter", task: "x", budgets: higher })).done;
    expect(result).toMatchObject({ status: "budget_exceeded", reason });
  });
});

describe("HTTP surface", () => {
  const auth = { authorization: "Bearer secret-key", "content-type": "application/json" };

  it("requires an API key", async () => {
    const app = createHttpApp(manager([{ text: "hi" }]), { apiKeys: ["secret-key"] });
    expect((await app.request("/v1/agents")).status).toBe(401);
    const res = await app.request("/v1/agents", { headers: auth });
    expect((await res.json()).agents[0].name).toBe("support");
  });

  it("runs synchronously with wait=true and validates input", async () => {
    const app = createHttpApp(manager([{ text: "All good." }]), { apiKeys: ["secret-key"] });
    const bad = await app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "support" }) });
    expect(bad.status).toBe(400);
    const res = await app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "support", task: "hi", wait: true }) });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.result.answer).toBe("All good.");
  });

  it("runs in the background, streams events over SSE, and accepts approvals", async () => {
    const m = manager(refundScript);
    const app = createHttpApp(m, { apiKeys: ["secret-key"] });
    const start = await app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "support", task: "Refund A1" }) });
    expect(start.status).toBe(202);
    const { runId } = await start.json();

    const sse = await app.request(`/v1/runs/${runId}/events`, { headers: auth });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
      const m2 = text.match(/event: approval_requested\ndata: (.+)\n/);
      if (m2 && !text.includes("approval_resolved")) {
        const { approvalId } = JSON.parse(m2[1]!);
        const ok = await app.request(`/v1/runs/${runId}/approvals/${approvalId}`, { method: "POST", headers: auth, body: JSON.stringify({ approved: true }) });
        expect(ok.status).toBe(200);
      }
    }
    expect(text).toContain("event: run_finished");
    const status = await (await app.request(`/v1/runs/${runId}`, { headers: auth })).json();
    expect(status.status).toBe("completed");
  });

  describe("onFinish output", () => {
    const count = defineTool({
      name: "count",
      description: "Counts the rounds that match a filter.",
      input: z.object({ id: z.string() }),
      readOnly: true,
      async run() {
        return "ok";
      },
    });
    const script = [{ toolCalls: [{ name: "count", input: { id: "c1" } }] }, { text: "They go B in {c1}." }];
    const appFor = (hooks: AgentConfig["hooks"]) =>
      createHttpApp(manager(script, { agents: { counter: { name: "counter", instructions: "Count.", tools: [count], sensors: [], hooks } } }), { apiKeys: ["secret-key"] });
    const start = async (app: ReturnType<typeof appFor>, wait: boolean) => {
      const res = await app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "counter", task: "Do they go B?", wait }) });
      return { httpStatus: res.status, body: await res.json() };
    };
    const get = async (app: ReturnType<typeof appFor>, runId: string) => (await app.request(`/v1/runs/${runId}`, { headers: auth })).json();
    const fill: AgentConfig["hooks"] = {
      onFinish: async (_ctx, answer, toolRecords) => {
        const { text } = await fillClaims(answer, toolRecords, { run: () => ({ matched: ["r1", "r2", "r3"], sample: ["r1", "r2", "r3"] }) });
        return { output: { lead: text } };
      },
    };

    it("is result.output in POST with wait and in GET; answer stays the model's text", async () => {
      const app = appFor(fill);
      const { httpStatus, body } = await start(app, true);
      expect(httpStatus).toBe(200);
      expect(body.result).toMatchObject({ status: "completed", output: { lead: "They go B in 3 of 3." }, answer: "They go B in {c1}." });
      expect((await get(app, body.runId)).result.output).toEqual({ lead: "They go B in 3 of 3." });
    });

    it("is in GET after a run started without wait", async () => {
      const app = appFor(fill);
      const { httpStatus, body } = await start(app, false);
      expect(httpStatus).toBe(202);
      await (await app.request(`/v1/runs/${body.runId}/events`, { headers: auth })).text(); // ends when the run does
      expect((await get(app, body.runId)).result.output).toEqual({ lead: "They go B in 3 of 3." });
    });

    it("a hook that throws fails the run with its error and no output", async () => {
      const app = appFor({
        onFinish: () => {
          throw new Error("no such map: Atlantis");
        },
      });
      const { body } = await start(app, true);
      expect(body).toMatchObject({ status: "error", result: { status: "error", reason: "no such map: Atlantis" } });
      expect(body.result).not.toHaveProperty("output");
    });

    it("is absent when the agent has no hook", async () => {
      const { body } = await start(appFor(undefined), true);
      expect(body.result.status).toBe("completed");
      expect(body.result).not.toHaveProperty("output");
    });
  });

  describe("cost cap per run", () => {
    const lookup = defineTool({
      name: "lookup",
      description: "Looks up one record by its id.",
      input: z.object({ id: z.string() }),
      readOnly: true,
      async run({ id }) {
        return `record ${id}`;
      },
    });
    const reader: AgentConfig = { name: "reader", instructions: "Look things up.", tools: [lookup], sensors: [] };
    // Made-up prices. MockProvider reports 100 input and 20 output tokens a call, so each call costs $0.12.
    const pricing = { inputPerMTok: 1000, outputPerMTok: 1000 };
    const threeCalls = () =>
      new MockProvider([{ toolCalls: [{ name: "lookup", input: { id: "a" } }] }, { toolCalls: [{ name: "lookup", input: { id: "b" } }] }, { text: "Done." }]);
    const post = async (extra: Partial<RunManagerOptions>, body: object = {}) => {
      const app = createHttpApp(manager([], { agents: { reader }, ...extra }), { apiKeys: ["secret-key"] });
      const res = await app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "reader", task: "Look up a and b", wait: true, ...body }) });
      return { httpStatus: res.status, body: await res.json() };
    };

    // Every place a cap can come from.
    const capFrom: Array<[string, Partial<RunManagerOptions>, object]> = [
      ["the request", {}, { budgets: { maxCostUsd: 0.2 } }],
      ["the server", { caps: { maxCostUsd: 0.2 } }, {}],
      ["the agent", { agents: { reader: { ...reader, budgets: { maxCostUsd: 0.2 } } } }, {}],
    ];

    it.each(capFrom)("a native run stops at a cap from %s and reports its cost", async (_, extra, request) => {
      const provider = threeCalls();
      const { httpStatus, body } = await post({ ...extra, pricing, runtimeFor: () => nativeRuntime(provider) }, request);
      expect(httpStatus).toBe(200);
      expect(body.result).toMatchObject({ status: "budget_exceeded", steps: 2, reason: expect.stringContaining("max cost ($0.2)") });
      expect(body.result.costUsd).toBeCloseTo(0.24);
      expect(provider.requests).toHaveLength(2);
    });

    it.each(capFrom)("native without prices refuses a cap from %s before any model call", async (_, extra, request) => {
      const provider = threeCalls();
      const { httpStatus, body } = await post({ ...extra, runtimeFor: () => nativeRuntime(provider) }, request);
      expect(httpStatus).toBe(400);
      expect(body.error).toContain("maxCostUsd: 0.2");
      expect(body.error).toContain("HARNESS_PRICE_INPUT_PER_MTOK and HARNESS_PRICE_OUTPUT_PER_MTOK");
      expect(provider.requests).toHaveLength(0);
    });

    it("openai-agents refuses a cap even with prices, and runs without one", async () => {
      const runFn = vi.fn(async () => ({ finalOutput: "Done.", history: [], rawResponses: [{ usage: {} }] }));
      const extra = { pricing, runtimeFor: () => openaiAgentsRuntime({ model: "fake", runFn }) };
      const refused = await post(extra, { budgets: { maxCostUsd: 0.2 } });
      expect(refused.httpStatus).toBe(400);
      expect(refused.body.error).toContain('"openai-agents" runtime doesn\'t enforce a cost cap');
      expect(runFn).not.toHaveBeenCalled();
      expect((await post(extra)).body.status).toBe("completed");
    });

    it("claude-agent-sdk takes a cap without prices", async () => {
      const budgets: unknown[] = [];
      const queryFn: ClaudeQueryFn = async function* (params) {
        budgets.push(params.options?.maxBudgetUsd);
        yield { type: "result", subtype: "success", result: "Done.", session_id: "s", total_cost_usd: 0.01, usage: {} };
      };
      const { httpStatus, body } = await post({ runtimeFor: () => claudeAgentSdkRuntime({ queryFn }) }, { budgets: { maxCostUsd: 0.2 } });
      expect(httpStatus).toBe(200);
      expect(body.result).toMatchObject({ status: "completed", costUsd: 0.01 });
      expect(budgets).toEqual([0.2]);
    });

    it("refuses a cap on a runtime it doesn't know", async () => {
      const run = vi.fn();
      const { httpStatus, body } = await post({ pricing, runtimeFor: () => ({ id: "custom:x", run }) }, { budgets: { maxCostUsd: 0.2 } });
      expect(httpStatus).toBe(400);
      expect(body.error).toContain('"custom" runtime');
      expect(run).not.toHaveBeenCalled();
    });

    it("with no cap, a native run completes and has a cost only when prices are set", async () => {
      const priced = await post({ pricing, runtimeFor: () => nativeRuntime(threeCalls()) });
      expect(priced.body.result.status).toBe("completed");
      expect(priced.body.result.costUsd).toBeCloseTo(0.36);
      const unpriced = await post({ runtimeFor: () => nativeRuntime(threeCalls()) });
      expect(unpriced.body.result.status).toBe("completed");
      expect(unpriced.body.result).not.toHaveProperty("costUsd");
    });

    it("a refused request holds no place in the weekly budget", async () => {
      const shared = { runsDir: tmp(), runtimeFor: () => nativeRuntime(new MockProvider([{ text: "Done." }])) };
      const app = createHttpApp(manager([], { agents: { reader }, ...shared }), { apiKeys: ["secret-key"] });
      const send = (extra: object) =>
        app.request("/v1/runs", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ agent: "reader", task: "x", wait: true, weeklyBudget: { key: "team-1", cap: 1, timeZone: "UTC" }, ...extra }),
        });
      expect((await send({ budgets: { maxCostUsd: 0.2 } })).status).toBe(400);
      const next = await send({});
      expect(next.status).toBe(200);
      expect((await next.json()).result.weeklyBudget).toMatchObject({ used: 1, left: 0 });
    });
  });

  it("limits concurrent runs per key and hides other callers' runs", async () => {
    const slow = new RunManager({
      agents: { support },
      runsDir: tmp(),
      runtimeFor: () => ({ id: "slow", run: () => new Promise(() => {}) }),
    });
    const app = createHttpApp(slow, { apiKeys: ["secret-key", "other-key"], maxConcurrentRunsPerKey: 1 });
    const post = () => app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify({ agent: "support", task: "x" }) });
    const first = await (await post()).json();
    expect((await post()).status).toBe(429);
    const other = await app.request(`/v1/runs/${first.runId}`, { headers: { authorization: "Bearer other-key" } });
    expect(other.status).toBe(404);
  });

  describe("holds a run's place from the request until the run ends", () => {
    const tooMany = { error: "Too many runs in progress for this key. Wait for one to finish." };
    const task = { agent: "support", task: "x" };
    const neverEnds: AgentRuntime = { id: "slow", run: () => new Promise(() => {}) };
    const appWith = (runtimeFor: RunManagerOptions["runtimeFor"], maxConcurrentRunsPerKey: number) =>
      createHttpApp(manager([], { runtimeFor }), { apiKeys: ["secret-key"], maxConcurrentRunsPerKey });
    const post = (app: ReturnType<typeof createHttpApp>, body: object) =>
      app.request("/v1/runs", { method: "POST", headers: auth, body: JSON.stringify(body) });

    it("starts one of five requests sent together when the limit is 1", async () => {
      const run = vi.fn(neverEnds.run);
      // Each start takes a moment, so all five requests arrive while the first is still starting.
      const app = appWith(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { id: "slow", run };
      }, 1);
      const responses = await Promise.all(Array.from({ length: 5 }, () => post(app, task)));
      expect(responses.map((r) => r.status).sort()).toEqual([202, 429, 429, 429, 429]);
      for (const r of responses.filter((r) => r.status === 429)) expect(await r.json()).toEqual(tooMany);
      expect(run).toHaveBeenCalledTimes(1);
    });

    // The next tests use a limit of 2 with another run still going: at 1, giving back two places looks the same as giving back one.
    it.each([
      { why: "the agent is unknown", body: { ...task, agent: "nobody" }, status: 404, answer: { error: expect.stringContaining('Unknown agent "nobody"') } },
      {
        why: "the weekly budget is used up",
        body: { ...task, weeklyBudget: { key: "team-1", cap: 0, timeZone: "UTC" } },
        status: 429,
        answer: { code: "weekly_budget_used_up" },
      },
      {
        why: "the runtime can't enforce the cost cap",
        body: { ...task, budgets: { maxCostUsd: 0.2 } },
        status: 400,
        answer: { error: expect.stringContaining("cost cap") },
      },
      { why: "the runtime can't be created", body: { ...task, runtime: "broken" }, status: 500, answer: { error: "Internal error" } },
    ])("gives back exactly one place when a start fails because $why", async ({ body, status, answer }) => {
      const app = appWith(async (name) => {
        if (name === "broken") throw new Error("no such runtime");
        return neverEnds;
      }, 2);
      expect((await post(app, task)).status).toBe(202);
      const failed = await post(app, body);
      expect(failed.status).toBe(status);
      expect(await failed.json()).toMatchObject(answer);
      expect((await post(app, task)).status).toBe(202);
      expect((await post(app, task)).status).toBe(429);
    });

    it.each([
      { ending: "an answer", wait: true, status: 200 },
      { ending: "an answer", wait: false, status: 202 },
      { ending: "an error", wait: true, status: 200 },
      { ending: "an error", wait: false, status: 202 },
      { ending: "no result", wait: true, status: 500 },
    ])("gives back exactly one place when a run ends with $ending (wait: $wait)", async ({ ending, wait, status }) => {
      const runs: Array<{ runId: string; resolve: (r: RunResult) => void; reject: (e: Error) => void }> = [];
      const app = appWith(() => ({ id: "held", run: ({ runId }) => new Promise((resolve, reject) => runs.push({ runId: runId!, resolve, reject })) }), 2);
      const first = post(app, { ...task, wait });
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      expect((await post(app, task)).status).toBe(202);
      expect((await post(app, task)).status).toBe(429);

      const { runId, resolve, reject } = runs[0]!;
      if (ending === "an error") reject(new Error("model unavailable"));
      else if (ending === "no result") resolve(undefined as never);
      else
        resolve({
          runId,
          status: "completed",
          answer: "All good.",
          steps: 1,
          usage: { inputTokens: 0, outputTokens: 0 },
          cacheHitRate: 0,
          toolRecords: [],
          traceFile: "",
          durationMs: 0,
        });
      expect((await first).status).toBe(status);
      if (!wait) await (await app.request(`/v1/runs/${runId}/events`, { headers: auth })).text(); // ends when the run does

      expect((await post(app, task)).status).toBe(202);
      const over = await post(app, task);
      expect(over.status).toBe(429);
      expect(await over.json()).toEqual(tooMany);
    });
  });

  describe("identifies each caller by a hash of the full key", () => {
    // Two keys that differ only at the end.
    const one = "sample-key-one";
    const two = "sample-key-two";
    const apiKeys = [one, two];
    const as = (key: string) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" });
    const startRun = (app: ReturnType<typeof createHttpApp>, key: string, wait = false) =>
      app.request("/v1/runs", { method: "POST", headers: as(key), body: JSON.stringify({ agent: "support", task: "Refund A1", wait }) });
    const expectUnknownRun = async (res: Response) => {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Unknown run" });
    };

    it("counts requests per minute per full key", async () => {
      const app = createHttpApp(manager([]), { apiKeys, maxRequestsPerMinutePerKey: 1 });
      const list = async (key: string) => (await app.request("/v1/agents", { headers: as(key) })).status;
      expect(await list(one)).toBe(200);
      expect(await list(one)).toBe(429);
      expect(await list(two)).toBe(200);
      expect(await list(two)).toBe(429);
    });

    it("counts runs in progress per full key", async () => {
      const m = manager([], { runtimeFor: () => ({ id: "slow", run: () => new Promise(() => {}) }) });
      const app = createHttpApp(m, { apiKeys, maxConcurrentRunsPerKey: 1 });
      expect((await startRun(app, one)).status).toBe(202);
      expect((await startRun(app, one)).status).toBe(429);
      expect((await startRun(app, two)).status).toBe(202);
      expect((await startRun(app, two)).status).toBe(429);
    });

    it("GET run answers only the key that started it", async () => {
      const app = createHttpApp(manager([{ text: "All good." }]), { apiKeys });
      const { runId } = await (await startRun(app, one, true)).json();
      await expectUnknownRun(await app.request(`/v1/runs/${runId}`, { headers: as(two) }));
      const own = await app.request(`/v1/runs/${runId}`, { headers: as(one) });
      expect(own.status).toBe(200);
      expect((await own.json()).result.answer).toBe("All good.");
    });

    it("GET events answers only the key that started the run", async () => {
      const app = createHttpApp(manager([{ text: "All good." }]), { apiKeys });
      const { runId } = await (await startRun(app, one, true)).json();
      await expectUnknownRun(await app.request(`/v1/runs/${runId}/events`, { headers: as(two) }));
      const own = await app.request(`/v1/runs/${runId}/events`, { headers: as(one) });
      expect(own.status).toBe(200);
      expect(await own.text()).toContain("event: run_finished");
    });

    it("POST approvals answers only the key that started the run", async () => {
      const m = manager(refundScript);
      const app = createHttpApp(m, { apiKeys });
      const { runId } = await (await startRun(app, one)).json();
      await vi.waitFor(() => expect(m.get(runId)!.pendingApprovals).toHaveLength(1));
      const { approvalId } = m.get(runId)!.pendingApprovals[0]!;
      const approve = (key: string) =>
        app.request(`/v1/runs/${runId}/approvals/${approvalId}`, { method: "POST", headers: as(key), body: JSON.stringify({ approved: true }) });
      await expectUnknownRun(await approve(two));
      expect(m.get(runId)!.pendingApprovals).toHaveLength(1);
      expect((await approve(one)).status).toBe(200);
      await vi.waitFor(() => expect(m.get(runId)!.status).toBe("completed"));
      expect(m.get(runId)!.result!.toolRecords[0]!.output).toBe("refunded A1");
    });

    it("keeps the key out of the run record's user", async () => {
      const m = manager([{ text: "All good." }]);
      const { runId } = await (await startRun(createHttpApp(m, { apiKeys }), one, true)).json();
      const user = m.get(runId)!.user!;
      // Shorter pieces could match the prefix or the hex by chance.
      const pieces = Array.from({ length: one.length - 3 }, (_, i) => one.slice(i, i + 4));
      expect(pieces.filter((piece) => user.includes(piece))).toEqual([]);
      expect(user).toMatch(/^key:[0-9a-f]{64}$/);
    });

    it("answers 401 to a key that isn't on the list", async () => {
      const app = createHttpApp(manager([]), { apiKeys });
      expect((await app.request("/v1/agents", { headers: as("sample-key-six") })).status).toBe(401);
    });

    it("answers 503 with no keys configured unless allowNoAuth is on", async () => {
      expect((await createHttpApp(manager([]), { apiKeys: [] }).request("/v1/agents")).status).toBe(503);
      expect((await createHttpApp(manager([]), { apiKeys: [], allowNoAuth: true }).request("/v1/agents")).status).toBe(200);
    });
  });
});

describe("MCP surface", () => {
  it("exposes each agent as a tool", async () => {
    const server = createMcpServer(manager([{ text: "Refund policy: 30 days." }]));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ask_support"]);
    const res: any = await client.callTool({ name: "ask_support", arguments: { task: "What is the refund policy?" } });
    expect(res.content[0].text).toBe("Refund policy: 30 days.");
    await client.close();
  });
});
