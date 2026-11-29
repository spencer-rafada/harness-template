import { describe, expect, it } from "vitest";
import { MockProvider, extractNumbers, groundedNumbers, llmJudge } from "../src/index.js";

const rec = (output: string) => [{ name: "t", input: {}, output, isError: false }];

describe("groundedNumbers", () => {
  const s = groundedNumbers();

  it("passes when numbers come from tool output (with rounding)", async () => {
    expect((await s.check({ task: "", answer: "66.7% or about 67%", toolRecords: rec('{"win_rate_pct":66.7}') })).pass).toBe(true);
  });

  it("accepts a fraction shown as a percent", async () => {
    expect((await s.check({ task: "", answer: "62.5%", toolRecords: rec('{"rate":0.625}') })).pass).toBe(true);
  });

  it("fails on made-up numbers and names them", async () => {
    const r = await s.check({ task: "", answer: "About 71.2% overall", toolRecords: rec('{"rate":62.5}') });
    expect(r.pass).toBe(false);
    expect(r.feedback).toContain("71.2%");
  });

  it("ignores small counts and error outputs", async () => {
    expect((await s.check({ task: "", answer: "Top 3 maps", toolRecords: [] })).pass).toBe(true);
    const r = await s.check({ task: "", answer: "55.5", toolRecords: [{ name: "t", input: {}, output: "55.5", isError: true }] });
    expect(r.pass).toBe(false);
  });

  it("parses numbers with commas", () => {
    expect(extractNumbers("1,300 PRs")[0]!.value).toBe(1300);
  });
});

describe("llmJudge", () => {
  it("parses the judge's JSON verdict", async () => {
    const judge = new MockProvider([{ text: '{"pass": false, "feedback": "Missing sample size"}' }]);
    const r = await llmJudge({ judge, rubric: "Must state n" }).check({ task: "t", answer: "a", toolRecords: [] });
    expect(r).toEqual({ pass: false, feedback: "Missing sample size" });
  });
});
