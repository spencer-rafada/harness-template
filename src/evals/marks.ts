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
 * Passes when every count marked for the case equals the run's count of the same name ("3" equals 3).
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
      const got = counts[name]!;
      if (digits(got) === mark) return [];
      const show = looks(got) === looks(mark) ? exact : String;
      return [`${name}: got ${show(got)}, marked ${show(mark)}`];
    });
    return wrong.length ? { pass: false, feedback: wrong.join("; ") } : { pass: true };
  };
}

/** A digits-only string as its number; anything else unchanged. */
const digits = (v: number | string) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v);
/** The value without spaces and invisible characters: two values with the same `looks` print alike. */
const looks = (v: number | string) => String(v).replace(/[^\x21-\x7e]/g, "");
/** Quotes a string and escapes its non-ASCII characters, so a hidden difference shows. */
const exact = (v: number | string) => JSON.stringify(v).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
