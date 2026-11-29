import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  MockProvider,
  defineTool,
  denyPatterns,
  groundedNumbers,
  requirePattern,
  runAgent,
  type DomainConfig,
  type ToolResultPart,
} from "../src/index.js";
import exampleDomain from "../domains/example-stats/domain.js";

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

const baseDomain = (over: Partial<DomainConfig> = {}): DomainConfig => ({
  name: "test",
  instructions: "Test domain.",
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
    const r = await runAgent({ provider, domain: baseDomain({ sensors: [groundedNumbers()] }), task: "x", runsDir });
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
    const r = await runAgent({ provider, domain: baseDomain({ sensors: [groundedNumbers()] }), task: "x", runsDir });
    expect(r.status).toBe("completed");
    const feedback = provider.requests[1]!.messages.at(-1)!.content[0] as { text: string };
    expect(feedback.text).toContain("not in any tool result");
  });

  it("stops with failed_verification after the retry cap", async () => {
    const provider = new MockProvider([{ text: "no sample size here" }]);
    const domain = baseDomain({
      sensors: [requirePattern("n", /n=\d+/, "add n")],
      budgets: { maxVerifyRetries: 1 },
    });
    const r = await runAgent({ provider, domain, task: "x", runsDir });
    expect(r.status).toBe("failed_verification");
    expect(r.steps).toBe(2);
  });

  it("enforces the step budget", async () => {
    const provider = new MockProvider(() => ({ toolCalls: [{ name: "echo", input: { text: String(Math.random()) } }] }));
    const r = await runAgent({ provider, domain: baseDomain({ budgets: { maxSteps: 3 } }), task: "x", runsDir });
    expect(r.status).toBe("budget_exceeded");
    expect(r.steps).toBe(3);
  });

  it("detects loops and tells the agent to change approach", async () => {
    const provider = new MockProvider((_req, turn) =>
      turn < 3 ? { toolCalls: [{ name: "echo", input: { text: "same" } }] } : { text: "done" },
    );
    await runAgent({ provider, domain: baseDomain({ budgets: { loopThreshold: 3 } }), task: "x", runsDir });
    const results = lastToolResults({ requests: provider.requests.slice(0, 4) } as MockProvider);
    expect(results[0]!.output).toContain("change your approach");
  });

  it("returns teaching errors for invalid input and unknown tools", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "echo", input: { wrong: 1 } }, { name: "nope", input: {} }] },
      { text: "done" },
    ]);
    await runAgent({ provider, domain: baseDomain(), task: "x", runsDir });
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
    const domain = baseDomain({
      policy: denyPatterns([{ pattern: /drop table/i, reason: "Destructive SQL is blocked" }]),
    });
    const r = await runAgent({ provider, domain, task: "x", runsDir });
    expect(lastToolResults(provider)[0]!.output).toContain("Not allowed");
    expect(r.toolRecords[0]!.isError).toBe(true);
  });

  it("offloads large tool outputs to a file the agent can read", async () => {
    const big = "x".repeat(20_000);
    const provider = new MockProvider([{ toolCalls: [{ name: "echo", input: { text: big } }] }, { text: "done" }]);
    await runAgent({ provider, domain: baseDomain({ budgets: { maxToolOutputChars: 1_000 } }), task: "x", runsDir });
    const out = lastToolResults(provider)[0]!.output;
    expect(out.length).toBeLessThan(1_500);
    expect(out).toContain("read_artifact");
  });

  it("keeps the system prompt identical across turns (cache-friendly)", async () => {
    const provider = new MockProvider([{ toolCalls: [{ name: "echo", input: { text: "a" } }] }, { text: "done" }]);
    await runAgent({ provider, domain: baseDomain(), task: "x", runsDir });
    expect(provider.requests[0]!.system).toBe(provider.requests[1]!.system);
    expect(provider.requests[0]!.tools).toEqual(provider.requests[1]!.tools);
  });
});

describe("domain template", () => {
  it("includes shared tools, sensors, and policy", async () => {
    const { domain } = await import("../domains/_template/domain.js");
    const { sharedTools, sharedSensors } = await import("../shared/index.js");
    for (const t of sharedTools) expect(domain.tools).toContain(t);
    for (const s of sharedSensors) expect(domain.sensors).toContain(s);
    expect(domain.policy).toBeDefined();
  });
});

describe("example-stats domain", () => {
  it("answers with grounded numbers and a sample size", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "query", input: { filter: { team: "Falcons" }, metric: "win_rate" } }] },
      { text: "The Falcons win 62.5% of their maps (n=8 matches)." },
    ]);
    const r = await runAgent({ provider, domain: exampleDomain, task: "Falcons win rate?", runsDir });
    expect(r.status).toBe("completed");
    expect(r.toolRecords[0]!.output).toContain("62.5");
  });

  it("lists skills in the prompt and loads them on demand", async () => {
    const provider = new MockProvider([
      { toolCalls: [{ name: "load_skill", input: { name: "compare-teams" } }] },
      { text: "No data to compare yet (no matches queried)." },
    ]);
    const r = await runAgent({ provider, domain: exampleDomain, task: "compare", runsDir });
    expect(provider.requests[0]!.system).toContain("compare-teams");
    expect(provider.requests[0]!.system).not.toContain("Compare only maps where both teams");
    expect(r.toolRecords[0]!.output).toContain("Compare only maps where both teams");
  });
});
