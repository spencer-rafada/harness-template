/**
 * Module: evals.
 * A reusable eval check: the agent's counts against the right counts a person marked.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { EvalCheck, RunResult } from "../core/types.js";

/** Eval case id -> count name -> the right count: a number, or "N of M" text like "3 of 3". */
const Marks = z.record(z.string(), z.record(z.string(), z.union([z.number(), z.string().regex(/^\d+ of \d+$/)])));

const EXAMPLE = '{ "<case id>": { "<count name>": "3 of 3" } }, where a count is a number or "N of M"';

/**
 * Passes when every count marked for the case equals the run's count of the same name.
 * A marked count the run doesn't have fails, and so does a case with no marks. A count the run
 * has but nobody marked is ignored.
 */
export function countsMatchMarks(opts: {
  /** Absolute path to the marks file. */
  file: string;
  /**
   * The run's counts by name, usually read from `result.output`. Name a count after what it
   * counts ("went_b"), not after the model's placeholder id ("c1"), which can change between runs.
   */
  counts: (result: RunResult) => Record<string, number | string> | Promise<Record<string, number | string>>;
}): EvalCheck {
  return async ({ caseId, result }) => {
    let text: string;
    try {
      text = readFileSync(opts.file, "utf8");
    } catch (err) {
      return { pass: false, feedback: `Can't read marks file ${opts.file} (${message(err)}). Create it, or fix the path. Use ${EXAMPLE}.` };
    }
    let marks: z.infer<typeof Marks>;
    try {
      marks = Marks.parse(JSON.parse(text));
    } catch (err) {
      const why = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ") : message(err);
      return { pass: false, feedback: `Marks file ${opts.file} isn't valid (${why}). Use ${EXAMPLE}.` };
    }
    const marked = Object.entries(Object.hasOwn(marks, caseId) ? marks[caseId]! : {});
    if (!marked.length) return { pass: false, feedback: `No counts are marked for case "${caseId}" in ${opts.file}. Add at least one, or remove this check from the case.` };

    const counts = await opts.counts(result);
    const wrong = marked.flatMap(([name, mark]) => {
      if (!Object.hasOwn(counts, name)) return [`${name}: missing from the run, marked ${mark}`];
      return counts[name] === mark ? [] : [`${name}: got ${counts[name]}, marked ${mark}`];
    });
    return wrong.length ? { pass: false, feedback: wrong.join("; ") } : { pass: true };
  };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
