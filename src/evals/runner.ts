/**
 * Module: evals.
 * Run a fixed set of real tasks after every harness change. Compare with the last report.
 * - Repeat cases (models vary run to run) and report consistency.
 * - Check the answer AND the path (trajectory): which tools, in what order, any errors.
 * - Ablation: remove one harness part and measure (Anthropic: one component at a time).
 * If you pass 100%, your cases are too easy — add the failures you see in traces.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { DomainConfig, ModelProvider, RunResult } from "../core/types.js";
import { runAgent, type RunOptions } from "../core/loop.js";
import type { AgentRuntime } from "../runtimes/types.js";
import { llmJudge } from "../verify/sensors.js";
import type { Pricing } from "../providers/index.js";

const Check = z.discriminatedUnion("type", [
  z.object({ type: z.literal("contains"), value: z.string(), caseSensitive: z.boolean().optional() }),
  z.object({ type: z.literal("not_contains"), value: z.string() }),
  z.object({ type: z.literal("regex"), pattern: z.string() }),
  z.object({ type: z.literal("status"), value: z.string() }),
  z.object({ type: z.literal("tool_called"), name: z.string() }),
  z.object({ type: z.literal("tool_not_called"), name: z.string() }),
  z.object({ type: z.literal("tool_order"), names: z.array(z.string()).min(2) }),
  z.object({ type: z.literal("no_tool_errors") }),
  z.object({ type: z.literal("max_tool_calls"), value: z.number() }),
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

export interface TrialReport {
  pass: boolean;
  failedChecks: string[];
  status: string;
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd?: number;
  durationMs: number;
  runId: string;
}

export interface CaseReport {
  id: string;
  /** Passed every trial. */
  pass: boolean;
  /** Share of trials that passed (1 = consistent pass, 0 = consistent fail, between = flaky). */
  passRate: number;
  trials: TrialReport[];
}

export interface EvalReport {
  domain: string;
  provider: string;
  createdAt: string;
  repeat: number;
  ablation: string[];
  /** Share of cases that passed every trial. */
  passRate: number;
  /** Share of all trials that passed. */
  trialPassRate: number;
  flakyCases: string[];
  totals: {
    trials: number;
    costUsd?: number;
    inputTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    avgSteps: number;
    avgDurationMs: number;
  };
  cases: CaseReport[];
}

export function loadCases(file: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return z.array(EvalCase).parse(raw);
}

/**
 * Remove harness parts for an ablation run.
 * Spec examples: "sensor:grounded_numbers", "tool:query", "skills", "instructions", "planning".
 */
export function ablate(domain: DomainConfig, without: string[]): DomainConfig {
  let d: DomainConfig = { ...domain };
  for (const spec of without) {
    const [kind, name] = spec.split(":");
    if (kind === "sensor") d = { ...d, sensors: d.sensors.filter((s) => s.name !== name) };
    else if (kind === "tool") d = { ...d, tools: d.tools.filter((t) => t.name !== name) };
    else if (kind === "skills") d = { ...d, skillsDir: undefined };
    else if (kind === "instructions") d = { ...d, instructions: "" };
    else if (kind === "planning") d = { ...d, planning: "off" };
    else if (kind === "hooks") d = { ...d, hooks: undefined };
    else if (kind === "sensors") d = { ...d, sensors: [] };
    else throw new Error(`Unknown ablation "${spec}". Use sensor:<name>, tool:<name>, sensors, skills, instructions, planning, hooks.`);
  }
  return d;
}

export async function runEvals(opts: {
  domain: DomainConfig;
  /** Runs cases with the native loop. Give this OR runtime. */
  provider?: ModelProvider;
  /** Runs cases with any runtime (native, Claude Agent SDK, OpenAI Agents...). */
  runtime?: AgentRuntime;
  judge?: ModelProvider;
  pricing?: Pricing;
  filter?: string;
  runsDir?: string;
  repeat?: number;
  without?: string[];
  runOptions?: Partial<RunOptions>;
  quiet?: boolean;
}): Promise<EvalReport> {
  if (!opts.domain.evalsFile) throw new Error(`Domain "${opts.domain.name}" has no evalsFile`);
  if (!opts.provider && !opts.runtime) throw new Error("Give runEvals a provider or a runtime");
  let cases = loadCases(opts.domain.evalsFile);
  if (opts.filter) cases = cases.filter((c) => c.id.includes(opts.filter!) || c.tags?.includes(opts.filter!));
  const repeat = Math.max(1, opts.repeat ?? 1);
  const ablation = opts.without ?? [];
  const domain = ablate(opts.domain, ablation);
  const log = (s: string) => !opts.quiet && console.log(s);

  const reports: CaseReport[] = [];
  for (const c of cases) {
    const trials: TrialReport[] = [];
    for (let t = 0; t < repeat; t++) {
      const result = opts.runtime
        ? await opts.runtime.run({ domain, task: c.task, pricing: opts.pricing, runsDir: opts.runsDir, approver: opts.runOptions?.approver })
        : await runAgent({ ...opts.runOptions, provider: opts.provider!, domain, task: c.task, pricing: opts.pricing, runsDir: opts.runsDir });
      const failedChecks: string[] = [];
      for (const check of c.checks) {
        if (!(await runCheck(check, result, c.task, opts.judge))) failedChecks.push(describe(check));
      }
      trials.push({
        pass: failedChecks.length === 0,
        failedChecks,
        status: result.status,
        steps: result.steps,
        toolCalls: result.toolRecords.length,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cachedInputTokens: result.usage.cachedInputTokens ?? 0,
        costUsd: result.costUsd,
        durationMs: result.durationMs,
        runId: result.runId,
      });
    }
    const passed = trials.filter((t) => t.pass).length;
    const rep: CaseReport = { id: c.id, pass: passed === trials.length, passRate: passed / trials.length, trials };
    reports.push(rep);
    const label = rep.pass ? "PASS " : passed > 0 ? "FLAKY" : "FAIL ";
    const failed = [...new Set(trials.flatMap((t) => t.failedChecks))];
    log(`${label} ${c.id}  (${passed}/${trials.length})${failed.length ? "  -> " + failed.join("; ") : ""}`);
  }

  const all = reports.flatMap((r) => r.trials);
  const sum = (f: (t: TrialReport) => number) => all.reduce((a, t) => a + f(t), 0);
  const inputTokens = sum((t) => t.inputTokens);
  const costs = all.map((t) => t.costUsd).filter((c): c is number => c !== undefined);
  const report: EvalReport = {
    domain: opts.domain.name,
    provider: opts.runtime?.id ?? opts.provider!.id,
    createdAt: new Date().toISOString(),
    repeat,
    ablation,
    passRate: reports.length ? reports.filter((r) => r.pass).length / reports.length : 0,
    trialPassRate: all.length ? all.filter((t) => t.pass).length / all.length : 0,
    flakyCases: reports.filter((r) => r.passRate > 0 && r.passRate < 1).map((r) => r.id),
    totals: {
      trials: all.length,
      costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : undefined,
      inputTokens,
      outputTokens: sum((t) => t.outputTokens),
      cacheHitRate: inputTokens ? sum((t) => t.cachedInputTokens) / inputTokens : 0,
      avgSteps: all.length ? sum((t) => t.steps) / all.length : 0,
      avgDurationMs: all.length ? sum((t) => t.durationMs) / all.length : 0,
    },
    cases: reports,
  };

  const dir = resolve(opts.runsDir ?? ".runs", "evals", opts.domain.name);
  mkdirSync(dir, { recursive: true });
  const previous = latestReport(dir, ablation);
  writeFileSync(join(dir, `${report.createdAt.replace(/[:.]/g, "-")}.json`), JSON.stringify(report, null, 2));

  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  const tt = report.totals;
  log(`\nPass rate: ${pct(report.passRate)} of cases, ${pct(report.trialPassRate)} of trials${ablation.length ? `  (without: ${ablation.join(", ")})` : ""}`);
  if (report.flakyCases.length) log(`Flaky: ${report.flakyCases.join(", ")}`);
  log(
    `Avg steps ${tt.avgSteps.toFixed(1)} · avg ${(tt.avgDurationMs / 1000).toFixed(1)}s · cache hit ${pct(tt.cacheHitRate)}` +
      (tt.costUsd !== undefined ? ` · total $${tt.costUsd.toFixed(4)}` : ` · ${tt.inputTokens + tt.outputTokens} tokens`),
  );
  if (previous) {
    const delta = report.passRate - previous.passRate;
    log(`Previous:  ${pct(previous.passRate)}  (${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(0)} pts)`);
    for (const c of report.cases) {
      const prev = previous.cases.find((p) => p.id === c.id);
      if (prev && prev.pass && !c.pass) log(`  REGRESSION: ${c.id}`);
    }
  }
  return report;
}

async function runCheck(check: Check, r: RunResult, task: string, judge?: ModelProvider): Promise<boolean> {
  const tools = r.toolRecords.map((t) => t.name);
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
      return tools.includes(check.name);
    case "tool_not_called":
      return !tools.includes(check.name);
    case "tool_order": {
      let i = 0;
      for (const name of tools) if (name === check.names[i]) i++;
      return i === check.names.length;
    }
    case "no_tool_errors":
      return r.toolRecords.every((t) => !t.isError);
    case "max_tool_calls":
      return r.toolRecords.length <= check.value;
    case "max_steps":
      return r.steps <= check.value;
    case "judge": {
      if (!judge) return false;
      const res = await llmJudge({ judge, rubric: check.rubric }).check({
        task,
        answer: r.answer,
        toolRecords: r.toolRecords,
        plan: r.plan,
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
    case "tool_not_called":
      return `${c.type}:${c.name}`;
    case "tool_order":
      return `tool_order:${c.names.join(">")}`;
    case "max_tool_calls":
    case "max_steps":
      return `${c.type}:${c.value}`;
    case "no_tool_errors":
    case "judge":
      return c.type;
  }
}

function latestReport(dir: string, ablation: string[]): EvalReport | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse();
  for (const f of files) {
    const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as EvalReport;
    // Compare like with like: same ablation set.
    if (JSON.stringify(r.ablation ?? []) === JSON.stringify(ablation)) return r;
  }
  return undefined;
}
