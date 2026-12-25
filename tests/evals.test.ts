import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockProvider, countsMatchMarks, lintAgent, runEvals, type AgentConfig, type EvalCheck, type ModelProvider, type RunResult } from "../src/index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-evals-"));

/** Runs one case, "rush", whose only check is the custom check "marks". The agent's output holds its counts. */
async function evalCounts(opts: { counts?: Record<string, number | string>; marks?: unknown; check?: EvalCheck; checkName?: string; quiet?: boolean }) {
  const dir = tmp();
  const evalsFile = join(dir, "cases.json");
  const marksFile = join(dir, "marks.json");
  writeFileSync(evalsFile, JSON.stringify([{ id: "rush", task: "Do they go B?", checks: [{ type: "custom", name: opts.checkName ?? "marks" }] }]));
  if (opts.marks !== undefined) writeFileSync(marksFile, typeof opts.marks === "string" ? opts.marks : JSON.stringify(opts.marks));
  const agent: AgentConfig = {
    name: "counter",
    instructions: "Count.",
    tools: [],
    sensors: [],
    hooks: { onFinish: () => ({ output: { counts: opts.counts ?? {} } }) },
    evalsFile,
    evalChecks: {
      marks: opts.check ?? countsMatchMarks({ file: marksFile, counts: (r: RunResult) => (r.output as { counts: Record<string, number | string> }).counts }),
    },
  };
  const report = await runEvals({ agent, provider: new MockProvider([{ text: "They do." }]), runsDir: dir, quiet: opts.quiet ?? true });
  return { trial: report.cases[0]!.trials[0]!, agent, marksFile };
}

describe("custom eval check: counts against a marks file", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes when every marked count matches, and ignores a count nobody marked", async () => {
    const { trial } = await evalCounts({ counts: { went_b: "3 of 3", saves: 2, extra: 9 }, marks: { rush: { went_b: "3 of 3", saves: 2 } } });
    expect(trial).toMatchObject({ pass: true, failedChecks: [] });
  });

  it("fails naming only the count that differs, with both values, in the report and the printed line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { trial } = await evalCounts({ counts: { went_b: "2 of 3", saves: 2 }, marks: { rush: { went_b: "3 of 3", saves: 2 } }, quiet: false });
    expect(trial).toMatchObject({ pass: false, failedChecks: ["custom:marks: went_b: got 2 of 3, marked 3 of 3"] });
    expect(log.mock.calls.flat().find((l) => String(l).startsWith("FAIL"))).toContain("went_b: got 2 of 3, marked 3 of 3");
  });

  it("fails when the sample differs but the count is the same", async () => {
    const { trial } = await evalCounts({ counts: { went_b: "3 of 4" }, marks: { rush: { went_b: "3 of 3" } } });
    expect(trial.failedChecks).toEqual(["custom:marks: went_b: got 3 of 4, marked 3 of 3"]);
  });

  it("treats a digit-only string and the same number as equal", async () => {
    const { trial } = await evalCounts({ counts: { saves: "3" }, marks: { rush: { saves: 3 } } });
    expect(trial).toMatchObject({ pass: true, failedChecks: [] });
    const other = await evalCounts({ counts: { saves: "4" }, marks: { rush: { saves: 3 } } });
    expect(other.trial.failedChecks).toEqual(["custom:marks: saves: got 4, marked 3"]);
  });

  it("shows the difference when two unequal values would print the same", async () => {
    const { trial } = await evalCounts({
      counts: { spaces: "3 of 3 ", nbsp: "3\u00a0of 3", type: "2.5" },
      marks: { rush: { spaces: "3 of 3", nbsp: "3 of 3", type: 2.5 } },
    });
    expect(trial.failedChecks).toEqual([
      'custom:marks: spaces: got "3 of 3 ", marked "3 of 3"; nbsp: got "3\\u00a0of 3", marked "3 of 3"; type: got "2.5", marked 2.5',
    ]);
  });

  it("fails when the run has no such count, even one marked 0 or named like an object method", async () => {
    const { trial } = await evalCounts({ counts: {}, marks: { rush: { went_b: 0, toString: 1 } } });
    expect(trial.failedChecks).toEqual(["custom:marks: went_b: missing from the run, marked 0; toString: missing from the run, marked 1"]);
  });

  it.each([
    ["no marks file", undefined, /Can't read marks file .*marks\.json.*Create it/],
    ["marks that aren't JSON", "{ nope", /marks\.json isn't valid.*Use/],
    ["a mark that isn't a count", { rush: { went_b: "most" } }, /marks\.json isn't valid.*Use/],
    ["no marks for the case", { other: { went_b: 1 } }, /No counts are marked for case "rush".*Add/],
    ["an empty entry for the case", { rush: {} }, /No counts are marked for case "rush".*Add/],
  ])("fails and says how to fix %s", async (_name, marks, message) => {
    const { trial } = await evalCounts({ counts: { went_b: 1 }, marks });
    expect(trial.pass).toBe(false);
    expect(trial.failedChecks).toHaveLength(1);
    expect(trial.failedChecks[0]).toMatch(message);
  });
});

describe("custom eval checks", () => {
  it("gives the check the case id, the task and the run result", async () => {
    const check = vi.fn<EvalCheck>(() => ({ pass: true }));
    const { trial } = await evalCounts({ check });
    expect(trial.pass).toBe(true);
    expect(check.mock.calls[0]![0]).toMatchObject({ caseId: "rush", task: "Do they go B?", result: { status: "completed", answer: "They do." } });
  });

  it("fails when the check throws, with its message", async () => {
    const { trial } = await evalCounts({ check: () => Promise.reject(new Error("no pool")) });
    expect(trial.pass).toBe(false);
    expect(trial.failedChecks[0]).toMatch(/^custom:marks: the check threw: no pool.*Fix/);
  });

  it.each([
    ["nothing", undefined],
    ["a fail with blank feedback", { pass: false, feedback: "" }],
  ])("fails when the check returns %s", async (_name, returned) => {
    const { trial } = await evalCounts({ check: (() => returned) as unknown as EvalCheck });
    expect(trial.pass).toBe(false);
    expect(trial.failedChecks[0]).toContain("Return { pass, feedback }");
  });

  it.each(["mraks", "toString"])("fails on the unregistered name %s in the eval and in the harness lint", async (checkName) => {
    const { trial, agent } = await evalCounts({ checkName });
    const message = `no eval check named "${checkName}". Add it to evalChecks in the agent's config, or fix the name (registered: marks)`;
    expect(trial.failedChecks).toEqual([`custom:${checkName}: ${message}`]);
    expect(lintAgent(agent).filter((i) => i.level === "error").map((i) => i.message)).toContain(`eval case rush: ${message}`);
  });

  it("the lint accepts a registered name", async () => {
    const { agent } = await evalCounts({ check: () => ({ pass: true }) });
    expect(lintAgent(agent).filter((i) => /eval/.test(i.message) && i.level === "error")).toEqual([]);
  });
});

describe("cost in the eval report", () => {
  it("is the run's own cost: the result, the trace's run_end, the trial and the total agree", async () => {
    const dir = tmp();
    const evalsFile = join(dir, "cases.json");
    writeFileSync(evalsFile, JSON.stringify([{ id: "one", task: "x", checks: [{ type: "custom", name: "keep" }] }]));
    let result: RunResult | undefined;
    const agent: AgentConfig = {
      name: "priced",
      instructions: "Answer.",
      tools: [],
      sensors: [],
      evalsFile,
      evalChecks: {
        keep: (ctx) => {
          result = ctx.result;
          return { pass: true };
        },
      },
    };
    const provider: ModelProvider = {
      id: "anthropic:claude-haiku-4-5",
      pricedAs: "anthropic:claude-haiku-4-5",
      complete: async () => ({
        content: [{ type: "text", text: "Done." }],
        stopReason: "end",
        usage: { inputTokens: 13_000, cachedInputTokens: 10_000, cacheWriteInputTokens: 2_000, outputTokens: 500 },
      }),
    };
    const report = await runEvals({ agent, provider, pricing: { inputPerMTok: 1, outputPerMTok: 5 }, runsDir: dir, quiet: true });
    const runEnd = readFileSync(result!.traceFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "run_end");
    expect(result!.costUsd).toBeCloseTo(0.007, 10);
    expect(runEnd.costUsd).toBe(result!.costUsd);
    expect(report.cases[0]!.trials[0]!.costUsd).toBe(result!.costUsd);
    expect(report.totals.costUsd).toBe(result!.costUsd);
  });
});
