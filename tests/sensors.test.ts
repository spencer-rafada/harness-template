import { describe, expect, it } from "vitest";
import { MockProvider, extractNumbers, fillClaims, groundedClaims, groundedNumbers, llmJudge, type CountRun, type ToolRecord } from "../src/index.js";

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

describe("groundedClaims", () => {
  // Fixture pool and count objects. Domain words are fine here; src/ stays generic.
  type Round = { id: string; side: "T" | "CT"; site: "A" | "B" | null };
  type Count = { id: string; where: Partial<Round>; test: Partial<Round> };
  const pool: Round[] = [
    { id: "r1", side: "T", site: "B" },
    { id: "r2", side: "T", site: "B" },
    { id: "r3", side: "T", site: "B" },
    { id: "r4", side: "CT", site: "A" },
    { id: "r5", side: "CT", site: null },
  ];
  const fits = (r: Round, q: Partial<Round>) => Object.entries(q).every(([k, v]) => r[k as keyof Round] === v);
  const runCount = (c: Count): CountRun => {
    const sample = pool.filter((r) => fits(r, c.where));
    return { sample: sample.map((r) => r.id), matched: sample.filter((r) => fits(r, c.test)).map((r) => r.id) };
  };
  // Stands in for "their T rounds on T side": the filter already fixes what the count asks.
  const decided = (c: Count) => {
    const key = Object.keys(c.test).find((k) => k in c.where);
    return key ? `the filter already decides ${key}` : null;
  };
  // The fixture `count` tool: the model sends a count object; its output is what the model saw.
  const countCall = (count: Count, output = '{"matched":1,"sample":1}', isError = false): ToolRecord => ({
    name: "count",
    input: count,
    output,
    isError,
  });
  const goB: Count = { id: "c1", where: { side: "T" }, test: { site: "B" } };
  const tOnT: Count = { id: "c2", where: { side: "T" }, test: { side: "T" } };
  const opts = { run: runCount, decided };

  describe("AC1: fills a placeholder from its count", () => {
    it("replaces {c1} with the count re-run over the whole pool, and carries its ids", async () => {
      // The tool output says 1 of 1; the sensor must ignore it and run the count itself.
      const r = await fillClaims("They go B in {c1}.", [countCall(goB)], opts);
      expect(r.text).toBe("They go B in 3 of 3.");
      expect(r.fills).toEqual([{ id: "c1", count: goB, matched: ["r1", "r2", "r3"], sample: ["r1", "r2", "r3"], text: "3 of 3" }]);
      expect(r.refused).toEqual([]);
      expect(r.removed).toEqual([]);
      expect(r.counted).toBe(true);
    });

    it("lets the agent format the fill, ids inline, without the ids counting as stray numbers", async () => {
      const format = (f: CountRun) => `${f.matched.length} of ${f.sample.length} (${f.matched.join(", ")})`;
      const r = await fillClaims("They go B in {c1}. Same plan each half.", [countCall(goB)], { ...opts, format });
      expect(r.text).toBe("They go B in 3 of 3 (r1, r2, r3). Same plan each half.");
      expect(r.removed).toEqual([]);
    });

    it("passes the sensor when every number was filled", async () => {
      const s = groundedClaims(opts);
      expect(await s.check({ task: "", answer: "They go B in {c1}.", toolRecords: [countCall(goB)] })).toEqual({ pass: true });
    });

    it("leaves an answer with no numbers alone and says nothing was counted", async () => {
      const r = await fillClaims("They like to go B.", [], opts);
      expect(r).toEqual({ text: "They like to go B.", fills: [], refused: [], removed: [], counted: false });
    });
  });

  describe("AC2: removes sentences with numbers it didn't fill", () => {
    it("removes a stray-number sentence and a mixed one, keeps the filled one", async () => {
      const answer = "They go B in {c1}. They win 7 rounds. They go B in {c1} and save 2 times. Stack B.";
      const r = await fillClaims(answer, [countCall(goB)], opts);
      expect(r.text).toBe("They go B in 3 of 3. Stack B.");
      expect(r.removed).toEqual(["They win 7 rounds.", "They go B in {c1} and save 2 times."]);
    });

    it("lists only the counts still in the text: one whose only sentence was removed isn't a fill", async () => {
      const onCt: Count = { id: "c3", where: { side: "CT" }, test: { site: "A" } };
      const gone = await fillClaims("They go B in {c1} and save 2 times. Stack B.", [countCall(goB)], opts);
      expect(gone).toMatchObject({ text: "Stack B.", fills: [], counted: false });
      const mixed = await fillClaims("They go B in {c1} and save 2 times. They go B in {c1}. They hold A in {c3} and win 7.", [countCall(goB), countCall(onCt)], opts);
      expect(mixed.text).toBe("They go B in 3 of 3.");
      expect(mixed.fills.map((f) => f.id)).toEqual(["c1"]);
      expect(mixed.counted).toBe(true);
    });

    it("removes a sentence whose placeholder has no count object", async () => {
      const r = await fillClaims("They go B in {c1}. They rush A in {c9}.", [countCall(goB)], opts);
      expect(r.text).toBe("They go B in 3 of 3.");
      expect(r.removed).toEqual(["They rush A in {c9}."]);
      expect(r.refused).toEqual([{ id: "c9", reason: expect.stringContaining("no count") }]);
    });

    it("does not bind a count whose tool call failed", async () => {
      const r = await fillClaims("They go B in {c1}.", [countCall(goB, "bad filter", true)], opts);
      expect(r.text).toBe("");
      expect(r.removed).toEqual(["They go B in {c1}."]);
    });

    it("does not split on a decimal point, and ignores list markers", async () => {
      const answer = "Plan:\n1. They plant 62.5% of the time. Then rotate.\n2. They go B in {c1}.";
      const r = await fillClaims(answer, [countCall(goB)], opts);
      expect(r.removed).toEqual(["They plant 62.5% of the time."]);
      expect(r.text).toBe("Plan:\n1. Then rotate.\n2. They go B in 3 of 3.");
    });

    it("drops a line whose only sentence was removed", async () => {
      const r = await fillClaims("- They go B in {c1}.\n- They win 7 rounds.\n- Stack B.", [countCall(goB)], opts);
      expect(r.text).toBe("- They go B in 3 of 3.\n- Stack B.");
    });

    it("uses the agent's number check when given one", async () => {
      const hasNumber = (s: string) => /\d|\b(?:three|most)\b/i.test(s);
      const r = await fillClaims("They go B in {c1}. They win most rounds.", [countCall(goB)], { ...opts, hasNumber });
      expect(r.text).toBe("They go B in 3 of 3.");
    });

    it("fails the sensor and names the removed sentence", async () => {
      const r = await groundedClaims(opts).check({ task: "", answer: "They go B in {c1}. They win 7 rounds.", toolRecords: [countCall(goB)] });
      expect(r.pass).toBe(false);
      expect(r.feedback).toContain("They win 7 rounds.");
    });
  });

  describe("AC3: refuses a count the filter already decides", () => {
    it("refuses with the rule's reason, does not run it, and removes its sentence", async () => {
      let ran = 0;
      const run = (c: Count) => (ran++, runCount(c));
      const r = await fillClaims("They go B in {c1}. They are on T side in {c2}.", [countCall(goB), countCall(tOnT)], { run, decided });
      expect(r.refused).toEqual([{ id: "c2", reason: "the filter already decides side" }]);
      expect(r.fills.map((f) => f.id)).toEqual(["c1"]);
      expect(ran).toBe(1);
      expect(r.text).toBe("They go B in 3 of 3.");
      expect(r.removed).toEqual(["They are on T side in {c2}."]);
    });

    it("fails the sensor with the reason in the feedback", async () => {
      const r = await groundedClaims(opts).check({ task: "", answer: "They are on T side in {c2}.", toolRecords: [countCall(tOnT)] });
      expect(r.pass).toBe(false);
      expect(r.feedback).toContain("{c2}");
      expect(r.feedback).toContain("the filter already decides side");
    });

    it("refuses a count whose run throws, with the error as the reason", async () => {
      const run = () => {
        throw new Error("unknown field: plant");
      };
      const r = await fillClaims("They go B in {c1}.", [countCall(goB)], { run });
      expect(r.refused).toEqual([{ id: "c1", reason: "unknown field: plant" }]);
      expect(r.text).toBe("");
    });

    it("refuses a count with an empty sample", async () => {
      const empty: Count = { id: "c3", where: { site: "A", side: "T" }, test: { site: "A" } };
      const r = await fillClaims("They hit A in {c3}.", [countCall(empty)], { run: runCount });
      expect(r.refused).toEqual([{ id: "c3", reason: expect.stringContaining("no items") }]);
    });
  });
});
