/**
 * Compare the latest eval report per model/runtime for an agent — for model upgrades and
 * runtime choices. Reads .runs/evals/<agent>/*.json (written by `npm run eval`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EvalReport } from "./runner.js";

export interface ComparisonRow {
  provider: string;
  createdAt: string;
  passRate: number;
  trialPassRate: number;
  flaky: number;
  avgSteps: number;
  avgDurationMs: number;
  cacheHitRate: number;
  costUsd?: number;
  trials: number;
}

export function compareReports(agent: string, runsDir = ".runs"): ComparisonRow[] {
  const dir = resolve(runsDir, "evals", agent);
  if (!existsSync(dir)) return [];
  const latest = new Map<string, EvalReport>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as EvalReport;
    if ((r.ablation ?? []).length) continue; // ablation runs are not model comparisons
    latest.set(r.provider, r);
  }
  return [...latest.values()]
    .map((r) => ({
      provider: r.provider,
      createdAt: r.createdAt,
      passRate: r.passRate,
      trialPassRate: r.trialPassRate,
      flaky: r.flakyCases.length,
      avgSteps: r.totals.avgSteps,
      avgDurationMs: r.totals.avgDurationMs,
      cacheHitRate: r.totals.cacheHitRate,
      costUsd: r.totals.costUsd !== undefined && r.totals.trials ? r.totals.costUsd / r.totals.trials : undefined,
      trials: r.totals.trials,
    }))
    .sort((a, b) => b.passRate - a.passRate || (a.costUsd ?? 0) - (b.costUsd ?? 0));
}

export function printComparison(agent: string, rows: ComparisonRow[]): void {
  if (!rows.length) {
    console.log(`No eval reports for ${agent}. Run: npm run eval -- --agent ${agent}`);
    return;
  }
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`.padStart(5);
  console.log(`Agent: ${agent}  (latest report per model/runtime)\n`);
  console.log("cases  trials  flaky  steps   time   cache  $/trial   model/runtime (date)");
  for (const r of rows) {
    console.log(
      `${pct(r.passRate)}  ${pct(r.trialPassRate)}   ${String(r.flaky).padStart(4)}  ${r.avgSteps.toFixed(1).padStart(5)}  ${(r.avgDurationMs / 1000).toFixed(1).padStart(5)}s  ${pct(r.cacheHitRate)}  ${r.costUsd !== undefined ? r.costUsd.toFixed(4).padStart(7) : "     — "}   ${r.provider} (${r.createdAt.slice(0, 10)})`,
    );
  }
}
