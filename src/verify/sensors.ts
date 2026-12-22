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

/** What running one count over the whole pool gives: the ids it matched, out of the ids it looked at. */
export interface CountRun {
  matched: string[];
  sample: string[];
}

/** A placeholder the sensor filled: the count object, its run, and the text put in its place. */
export interface ClaimFill extends CountRun {
  id: string;
  count: unknown;
  text: string;
}

/** A placeholder the sensor would not fill, and why. */
export interface ClaimRefusal {
  id: string;
  reason: string;
}

export interface FilledClaims {
  /** The answer with placeholders filled and every sentence holding an unfilled number removed. */
  text: string;
  /** The filled placeholders that are in `text`. One whose every sentence was removed isn't listed. */
  fills: ClaimFill[];
  refused: ClaimRefusal[];
  /** Removed sentences, as the model wrote them. */
  removed: string[];
  /** True when `text` has at least one filled placeholder. False means no number in it was counted. */
  counted: boolean;
}

export interface GroundedClaimsOptions<C = unknown> {
  /** Runs a count object over the whole pool. The tool's own output is never used. */
  run: (count: C) => CountRun | Promise<CountRun>;
  /** The agent's "already decided" rule: a reason to refuse the count, or null to run it. */
  decided?: (count: C) => string | null | undefined | Promise<string | null | undefined>;
  /** Name of the tool the model sends count objects to. Default "count". */
  tool?: string;
  /**
   * Finds the count objects behind the placeholders. Default: the input of every successful call
   * to `tool` whose input has a string `id`; a later call with the same id wins.
   */
  bind?: (toolRecords: ToolRecord[]) => { id: string; count: C }[];
  /** Text put in place of a placeholder. Default "N of M". */
  format?: (run: CountRun) => string;
  /** Whether a sentence (with its filled placeholders taken out) still holds a number. Default: any digit-number. */
  hasNumber?: (sentence: string) => boolean;
}

const PLACEHOLDER = /\{([A-Za-z][\w-]*)\}/g;
const LIST_MARKER = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;

function defaultBind<C>(tool: string) {
  return (toolRecords: ToolRecord[]): { id: string; count: C }[] =>
    toolRecords.flatMap((r) => {
      const id = (r.input as { id?: unknown } | null)?.id;
      return r.name === tool && !r.isError && typeof id === "string" ? [{ id, count: r.input as C }] : [];
    });
}

/**
 * Grounded claims: the model writes each number as a placeholder ("it worked in {c1}") bound to a
 * count object it sent to the count tool. This runs every bound count with the agent's `run`,
 * refuses a count the agent's `decided` rule rejects (or whose run throws or looks at no items),
 * puts "N of M" in each filled placeholder, and removes every sentence that still holds a number
 * or a placeholder it didn't fill. Pure: returns the new text; nothing is sent anywhere.
 */
export async function fillClaims<C>(answer: string, toolRecords: ToolRecord[], opts: GroundedClaimsOptions<C>): Promise<FilledClaims> {
  const format = opts.format ?? ((r: CountRun) => `${r.matched.length} of ${r.sample.length}`);
  const hasNumber = opts.hasNumber ?? ((s: string) => extractNumbers(s).length > 0);
  const bound = new Map((opts.bind ?? defaultBind<C>(opts.tool ?? "count"))(toolRecords).map((b) => [b.id, b.count]));

  const fills = new Map<string, ClaimFill>();
  const refused: ClaimRefusal[] = [];
  for (const id of new Set([...answer.matchAll(PLACEHOLDER)].map((m) => m[1]!))) {
    if (!bound.has(id)) {
      refused.push({ id, reason: `no count was sent with id "${id}"` });
      continue;
    }
    const count = bound.get(id) as C;
    let reason: string | null | undefined;
    let result: CountRun | undefined;
    try {
      reason = await opts.decided?.(count);
      if (!reason) result = await opts.run(count);
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
    if (!reason && result && !result.sample.length) reason = "the count looked at no items";
    if (reason || !result) refused.push({ id, reason: reason || "the count gave no result" });
    else fills.set(id, { id, count, matched: result.matched, sample: result.sample, text: format(result) });
  }

  const removed: string[] = [];
  const keep = (sentence: string): boolean => {
    const unfilled = [...sentence.matchAll(PLACEHOLDER)].some((m) => !fills.has(m[1]!));
    if (!unfilled && !hasNumber(sentence.replace(PLACEHOLDER, ""))) return true;
    removed.push(sentence);
    return false;
  };
  const lines: string[] = [];
  for (const line of answer.split("\n")) {
    const marker = line.match(LIST_MARKER)?.[0] ?? "";
    const body = line.slice(marker.length);
    if (!body.trim()) {
      lines.push(line);
      continue;
    }
    const kept = body.split(/(?<=[.!?])\s+/).filter(keep);
    if (kept.length) lines.push(marker + kept.join(" "));
  }
  const kept = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const text = kept.replace(PLACEHOLDER, (m, id: string) => fills.get(id)?.text ?? m);
  const shown = [...fills.values()].filter((f) => kept.includes(`{${f.id}}`));

  return { text, fills: shown, refused, removed, counted: shown.length > 0 };
}

/**
 * Sensor form of `fillClaims`: fails, with feedback for the model, when a count was refused or a
 * sentence would be removed. Passing does not change the answer: the run still finishes with the
 * model's text, placeholders included. Call `fillClaims` in `onFinish` and return the text as `output`.
 */
export function groundedClaims<C>(opts: GroundedClaimsOptions<C>): Sensor {
  return {
    name: "grounded_claims",
    kind: "computational",
    async check({ answer, toolRecords }) {
      const r = await fillClaims(answer, toolRecords, opts);
      if (!r.refused.length && !r.removed.length) return { pass: true };
      const parts: string[] = [];
      if (r.refused.length) parts.push(`These counts were refused: ${r.refused.map((x) => `{${x.id}}: ${x.reason}`).join("; ")}.`);
      if (r.removed.length) parts.push(`These sentences have a number no count filled and would be removed: ${r.removed.map((x) => `"${x}"`).join(" ")}`);
      parts.push(
        `Write every number as a placeholder like {c1}, bound to a count you sent with the ${opts.tool ?? "count"} tool. ` +
          `Drop or change a refused count, or remove the number.`,
      );
      return { pass: false, feedback: parts.join(" ") };
    },
  };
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
