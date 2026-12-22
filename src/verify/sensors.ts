/**
 * Module: verification (sensors).
 * Prefer computational sensors (code decides). Add inferential ones (a model decides) only
 * where code can't judge. Feedback is written for the model: what failed + how to fix it.
 */
import type { ModelProvider, Sensor, ToolRecord } from "../core/types.js";

/** Fails if the answer doesn't match a pattern. Cheap and repeatable. */
export function requirePattern(name: string, pattern: RegExp, feedback: string): Sensor {
  return {
    name,
    kind: "computational",
    async check({ answer }) {
      return pattern.test(answer) ? { pass: true } : { pass: false, feedback };
    },
  };
}

/** Fails if the answer is empty or too long. */
export function answerLength(opts: { min?: number; max?: number } = {}): Sensor {
  const min = opts.min ?? 1;
  const max = opts.max ?? 4_000;
  return {
    name: "answer_length",
    kind: "computational",
    async check({ answer }) {
      const n = answer.trim().length;
      if (n < min) return { pass: false, feedback: "The answer is empty. Give a final answer." };
      if (n > max) return { pass: false, feedback: `The answer is ${n} chars. Keep it under ${max}.` };
      return { pass: true };
    },
  };
}

/**
 * Grounding check: every number in the answer must come from a tool result.
 * This blocks made-up stats. Small integers (counts like "3 options") are ignored by default.
 */
export function groundedNumbers(opts: { ignoreBelow?: number } = {}): Sensor {
  const ignoreBelow = opts.ignoreBelow ?? 10;
  return {
    name: "grounded_numbers",
    kind: "computational",
    async check({ answer, toolRecords }) {
      const sourceNums = toolRecords.filter((r) => !r.isError).flatMap((r) => extractNumbers(r.output));
      const answerNums = extractNumbers(answer).filter((n) => !(Number.isInteger(n.value) && Math.abs(n.value) < ignoreBelow));
      const ungrounded = answerNums.filter((a) => !sourceNums.some((s) => matches(a, s.value)));
      if (!ungrounded.length) return { pass: true };
      return {
        pass: false,
        feedback:
          `These numbers are not in any tool result: ${ungrounded.map((n) => n.raw).join(", ")}. ` +
          `Get them with a tool, or remove them. Do not estimate.`,
      };
    },
  };
}

/** STUB */
export interface CountRun { matched: string[]; sample: string[] }
export interface ClaimFill { id: string; count: unknown; matched: string[]; sample: string[]; text: string }
export interface ClaimRefusal { id: string; reason: string }
export interface FilledClaims { text: string; fills: ClaimFill[]; refused: ClaimRefusal[]; removed: string[]; counted: boolean }
export interface GroundedClaimsOptions<C = unknown> {
  run: (count: C) => CountRun | Promise<CountRun>;
  decided?: (count: C) => string | null | undefined | Promise<string | null | undefined>;
  tool?: string;
  bind?: (toolRecords: ToolRecord[]) => { id: string; count: C }[];
  format?: (fill: CountRun) => string;
  hasNumber?: (sentence: string) => boolean;
}
export async function fillClaims<C>(answer: string, _toolRecords: ToolRecord[], _opts: GroundedClaimsOptions<C>): Promise<FilledClaims> {
  return { text: answer, fills: [], refused: [], removed: [], counted: false };
}
export function groundedClaims<C>(_opts: GroundedClaimsOptions<C>): Sensor {
  return { name: "grounded_claims", kind: "computational", async check() { return { pass: true }; } };
}

type Num = { raw: string; value: number; decimals: number; percent: boolean };

export function extractNumbers(text: string): Num[] {
  const out: Num[] = [];
  for (const m of text.matchAll(/-?\d[\d,]*(?:\.\d+)?%?/g)) {
    const raw = m[0];
    const clean = raw.replace(/,/g, "").replace("%", "");
    const value = Number(clean);
    if (Number.isNaN(value)) continue;
    const decimals = clean.includes(".") ? clean.split(".")[1]!.length : 0;
    out.push({ raw, value, decimals, percent: raw.endsWith("%") });
  }
  return out;
}

function matches(a: Num, source: number): boolean {
  const round = (x: number) => Math.round(x * 10 ** a.decimals) / 10 ** a.decimals;
  if (round(source) === a.value) return true;
  // Allow 0.625 in a tool result to appear as 62.5% in the answer.
  if (a.percent && round(source * 100) === a.value) return true;
  return false;
}

/**
 * Inferential sensor: a separate model grades the answer against a rubric.
 * Use a different model from the generator when you can, and tune the rubric by reading
 * its decisions in the traces (out of the box, judges are too lenient).
 */
export interface JudgeExample {
  task: string;
  answer: string;
  pass: boolean;
  feedback: string;
}

export function llmJudge(opts: {
  name?: string;
  judge: ModelProvider;
  rubric: string;
  /** Graded examples calibrate the judge and reduce score drift (Anthropic). Include failures. */
  examples?: JudgeExample[];
}): Sensor {
  const examples = opts.examples?.length
    ? "\n\nGraded examples:\n" +
      opts.examples
        .map(
          (e, i) =>
            `Example ${i + 1}\nTask: ${e.task}\nAnswer: ${e.answer}\nVerdict: ${JSON.stringify({ pass: e.pass, feedback: e.feedback })}`,
        )
        .join("\n\n")
    : "";
  return {
    name: opts.name ?? "llm_judge",
    kind: "inferential",
    async check({ task, answer, toolRecords, plan }) {
      const evidence = toolRecords
        .slice(-10)
        .map((r) => `- ${r.name}(${JSON.stringify(r.input)}) -> ${r.output.slice(0, 1_500)}`)
        .join("\n");
      const criteria = plan?.acceptanceCriteria.length
        ? `\n\nAcceptance criteria the agent agreed to:\n${plan.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
        : "";
      const res = await opts.judge.complete({
        system:
          "You are a strict reviewer. You did not write this answer. Find real problems; do not approve weak work. " +
          'Reply with JSON only: {"pass": boolean, "feedback": string}. Feedback says exactly what to fix.',
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Rubric:\n${opts.rubric}${criteria}${examples}\n\nTask:\n${task}\n\nTool evidence:\n${evidence || "(none)"}\n\nAnswer:\n${answer}`,
              },
            ],
          },
        ],
        tools: [],
        maxTokens: 600,
      });
      const text = res.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      const json = text.match(/\{[\s\S]*\}/)?.[0];
      try {
        const parsed = JSON.parse(json ?? "");
        return { pass: Boolean(parsed.pass), feedback: String(parsed.feedback ?? "") };
      } catch {
        return { pass: false, feedback: `Judge returned invalid output: ${text.slice(0, 200)}` };
      }
    },
  };
}
