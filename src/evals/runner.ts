/**
 * Module: evals.
 * Run a fixed set of real tasks after every harness change. Compare with the last report.
 * If you pass 100%, your cases are too easy — add the failures you see in traces.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { DomainConfig, ModelProvider, RunResult } from "../core/types.js";
import { runAgent } from "../core/loop.js";
import { llmJudge } from "../verify/sensors.js";
import type { Pricing } from "../providers/index.js";

const Check = z.discriminatedUnion("type", [
  z.object({ type: z.literal("contains"), value: z.string(), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("not_contains"), value: z.string() }),
  z.object({ type: z.literal("regex"), pattern: z.string() }),
  z.object({ type: z.literal("status"), value: z.string() }),
  z.object({ type: z.literal("tool_called"), name: z.string() }),
  z.object({ type: z.literal("max_steps"), value: z.number() }),
  z.object({ type: z.literal("judge"), rubric: z.string() }),
]);
type Check = z.infer<typeof Check>;

export const EvalCase = z.object({
  id: z.string(),
  task: z.string(),
  checks: z.array(Check).min(1),
  tags: z.array(z.string()).optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

export interface CaseReport {
  id: string;
  pass: boolean;
  failedChecks: string[];
  status: string;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  durationMs: number;
  runId: string;
}

export interface EvalReport {
  domain: string;
  provider: string;
  createdAt: string;
  passRate: number;
  cases: CaseReport[];
}

export function loadCases(file: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return z.array(EvalCase).parse(raw);
}

export async function runEvals(opts: {
  domain: DomainConfig;
  provider: ModelProvider;
  judge?: ModelProvider;
  pricing?: Pricing;
  filter?: string;
  runsDir?: string;
}): Promise<EvalReport> {
  if (!opts.domain.evalsFile) throw new Error(`Domain "${opts.domain.name}" has no evalsFile`);
  let cases = loadCases(opts.domain.evalsFile);
  if (opts.filter) cases = cases.filter((c) => c.id.includes(opts.filter!) || c.tags?.includes(opts.filter!));

  const reports: CaseReport[] = [];
  for (const c of cases) {
    const result = await runAgent({
      provider: opts.provider,
      domain: opts.domain,
      task: c.task,
      pricing: opts.pricing,
      runsDir: opts.runsDir,
    });
    const failedChecks: string[] = [];
    for (const check of c.checks) {
      const ok = await runCheck(check, result, c.task, opts.judge);
      if (!ok) failedChecks.push(describe(check));
    }
    const rep: CaseReport = {
      id: c.id,
      pass: failedChecks.length === 0,
      failedChecks,
      status: result.status,
      steps: result.steps,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      costUsd: result.costUsd,
      durationMs: result.durationMs,
      runId: result.runId,
    };
    reports.push(rep);
    console.log(`${rep.pass ? "PASS" : "FAIL"}  ${c.id}  (${rep.status}, ${rep.steps} steps)${rep.pass ? "" : "  -> " + failedChecks.join("; ")}`);
  }

  const report: EvalReport = {
    domain: opts.domain.name,
    provider: opts.provider.id,
    createdAt: new Date().toISOString(),
    passRate: reports.length ? reports.filter((r) => r.pass).length / reports.length : 0,
    cases: reports,
  };

  const dir = resolve(opts.runsDir ?? ".runs", "evals", opts.domain.name);
  mkdirSync(dir, { recursive: true });
  const previous = latestReport(dir);
  writeFileSync(join(dir, `${report.createdAt.replace(/[:.]/g, "-")}.json`), JSON.stringify(report, null, 2));

  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  console.log(`\nPass rate: ${pct(report.passRate)} (${reports.filter((r) => r.pass).length}/${reports.length})`);
  if (previous) {
    const delta = report.passRate - previous.passRate;
    console.log(`Previous:  ${pct(previous.passRate)}  (${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(0)} pts)`);
    for (const c of report.cases) {
      const prev = previous.cases.find((p) => p.id === c.id);
      if (prev && prev.pass && !c.pass) console.log(`  REGRESSION: ${c.id}`);
    }
  }
  return report;
}

async function runCheck(check: Check, r: RunResult, task: string, judge?: ModelProvider): Promise<boolean> {
  switch (check.type) {
    case "contains":
      return check.caseSensitive
        ? r.answer.includes(check.value)
        : r.answer.toLowerCase().includes(check.value.toLowerCase());
    case "not_contains":
      return !r.answer.toLowerCase().includes(check.value.toLowerCase());
    case "regex":
      return new RegExp(check.pattern, "i").test(r.answer);
    case "status":
      return r.status === check.value;
    case "tool_called":
      return r.toolRecords.some((t) => t.name === check.name);
    case "max_steps":
      return r.steps <= check.value;
    case "judge": {
      if (!judge) return false;
      const res = await llmJudge({ judge, rubric: check.rubric }).check({
        task,
        answer: r.answer,
        toolRecords: r.toolRecords,
      });
      return res.pass;
    }
  }
}

function describe(c: Check): string {
  switch (c.type) {
    case "contains":
    case "not_contains":
    case "status":
      return `${c.type}:${c.value}`;
    case "regex":
      return `regex:${c.pattern}`;
    case "tool_called":
      return `tool_called:${c.name}`;
    case "max_steps":
      return `max_steps:${c.value}`;
    case "judge":
      return "judge";
  }
}

function latestReport(dir: string): EvalReport | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const last = files.at(-1);
  return last ? (JSON.parse(readFileSync(join(dir, last), "utf8")) as EvalReport) : undefined;
}
