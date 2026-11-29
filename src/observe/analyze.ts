/**
 * Error analysis over traces (LangChain trace analyzer, Hamel Husain's error analysis).
 * Code-only: groups failures by cause, shows tool error rates, and answers Fowler's
 * question "if a sensor never fires, is quality high or is the sensor weak?".
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface Ev {
  type: string;
  [k: string]: any;
}

export interface RunSummary {
  runId: string;
  domain: string;
  task: string;
  status: string;
  steps: number;
  cause?: string;
}

export interface Analysis {
  runs: number;
  byStatus: Record<string, number>;
  failureCauses: Array<{ cause: string; count: number; runIds: string[] }>;
  sensors: Array<{ name: string; kind: string; checks: number; fails: number; failRate: number }>;
  tools: Array<{ name: string; calls: number; errors: number; timeouts: number; errorRate: number; avgLatencyMs: number }>;
  loops: number;
  budgetWarnings: number;
  compactions: number;
  policyDenials: number;
  approvals: { approved: number; rejected: number };
  avgSteps: number;
  cacheHitRate: number;
  failingRuns: RunSummary[];
}

export function loadTraces(runsDir = ".runs", opts: { domain?: string; last?: number } = {}): Array<{ runId: string; events: Ev[] }> {
  const base = resolve(runsDir);
  if (!existsSync(base)) return [];
  const ids = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "evals" && d.name !== "improve")
    .map((d) => d.name)
    .sort();
  const runs: Array<{ runId: string; events: Ev[] }> = [];
  for (const id of ids) {
    const file = join(base, id, "trace.jsonl");
    if (!existsSync(file)) continue;
    const events = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Ev);
    const start = events.find((e) => e.type === "run_start");
    if (opts.domain && start?.domain !== opts.domain) continue;
    if (start?.depth) continue; // sub-agent runs are analyzed through their parents
    runs.push({ runId: id, events });
  }
  return opts.last ? runs.slice(-opts.last) : runs;
}

export function analyze(traces: Array<{ runId: string; events: Ev[] }>): Analysis {
  const byStatus: Record<string, number> = {};
  const causes = new Map<string, string[]>();
  const sensors = new Map<string, { kind: string; checks: number; fails: number }>();
  const tools = new Map<string, { calls: number; errors: number; timeouts: number; latency: number }>();
  let loops = 0, warnings = 0, compactions = 0, denials = 0, approved = 0, rejected = 0, steps = 0, input = 0, cached = 0;
  const failingRuns: RunSummary[] = [];

  for (const { runId, events } of traces) {
    const start = events.find((e) => e.type === "run_start");
    const end = [...events].reverse().find((e) => e.type === "run_end");
    const status = end?.status ?? "incomplete";
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    steps += end?.steps ?? 0;
    input += end?.inputTokens ?? 0;
    cached += end?.cachedInputTokens ?? 0;

    for (const e of events) {
      if (e.type === "sensor") {
        const s = sensors.get(e.name) ?? { kind: e.kind, checks: 0, fails: 0 };
        s.checks++;
        if (!e.pass) s.fails++;
        sensors.set(e.name, s);
      } else if (e.type === "tool_call") {
        const t = tools.get(e.name) ?? { calls: 0, errors: 0, timeouts: 0, latency: 0 };
        t.calls++;
        t.latency += e.latencyMs ?? 0;
        if (e.isError) t.errors++;
        if (e.timedOut) t.timeouts++;
        tools.set(e.name, t);
      } else if (e.type === "loop_detected") loops++;
      else if (e.type === "budget_warning") warnings++;
      else if (e.type === "compacted") compactions++;
      else if (e.type === "policy_denied") denials++;
      else if (e.type === "approval") e.approved ? approved++ : rejected++;
    }

    if (status !== "completed") {
      const cause = causeOf(status, events);
      causes.set(cause, [...(causes.get(cause) ?? []), runId]);
      failingRuns.push({ runId, domain: start?.domain ?? "?", task: start?.task ?? "", status, steps: end?.steps ?? 0, cause });
    }
  }

  return {
    runs: traces.length,
    byStatus,
    failureCauses: [...causes.entries()]
      .map(([cause, runIds]) => ({ cause, count: runIds.length, runIds }))
      .sort((a, b) => b.count - a.count),
    sensors: [...sensors.entries()]
      .map(([name, s]) => ({ name, kind: s.kind, checks: s.checks, fails: s.fails, failRate: s.checks ? s.fails / s.checks : 0 }))
      .sort((a, b) => b.failRate - a.failRate),
    tools: [...tools.entries()]
      .map(([name, t]) => ({
        name,
        calls: t.calls,
        errors: t.errors,
        timeouts: t.timeouts,
        errorRate: t.calls ? t.errors / t.calls : 0,
        avgLatencyMs: t.calls ? t.latency / t.calls : 0,
      }))
      .sort((a, b) => b.errorRate - a.errorRate),
    loops,
    budgetWarnings: warnings,
    compactions,
    policyDenials: denials,
    approvals: { approved, rejected },
    avgSteps: traces.length ? steps / traces.length : 0,
    cacheHitRate: input ? cached / input : 0,
    failingRuns,
  };
}

function causeOf(status: string, events: Ev[]): string {
  if (status === "budget_exceeded") {
    const b = events.find((e) => e.type === "budget_exceeded");
    return `budget: ${String(b?.reason ?? "?").replace(/\s*\(.*\)/, "")}`;
  }
  if (status === "failed_verification") {
    const lastStep = Math.max(...events.filter((e) => e.type === "sensor").map((e) => e.step));
    const failed = events.filter((e) => e.type === "sensor" && e.step === lastStep && !e.pass).map((e) => e.name);
    return `checks failed: ${failed.join(", ") || "?"}`;
  }
  if (status === "error") {
    const err = events.find((e) => e.type === "error");
    return `error: ${String(err?.message ?? "?").slice(0, 80)}`;
  }
  return status;
}

export function printAnalysis(a: Analysis, domainSensors: string[] = []): void {
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  console.log(`Runs: ${a.runs}   ${Object.entries(a.byStatus).map(([k, v]) => `${k}=${v}`).join("  ")}`);
  console.log(`Avg steps ${a.avgSteps.toFixed(1)} · cache hit ${pct(a.cacheHitRate)} · loops ${a.loops} · budget warnings ${a.budgetWarnings} · compactions ${a.compactions} · denials ${a.policyDenials} · approvals ${a.approvals.approved}/${a.approvals.approved + a.approvals.rejected}`);

  if (a.failureCauses.length) {
    console.log("\nFailure causes (fix the top one first):");
    for (const c of a.failureCauses) console.log(`  ${c.count}×  ${c.cause}   e.g. ${c.runIds.slice(-2).join(", ")}`);
  }

  console.log("\nSensors:");
  for (const s of a.sensors) {
    const flag = s.fails === 0 && s.checks >= 10 ? "   <- never fires: strong quality, or a weak check?" : "";
    console.log(`  ${s.name.padEnd(24)} ${s.kind.padEnd(13)} fails ${s.fails}/${s.checks} (${pct(s.failRate)})${flag}`);
  }
  const seen = new Set(a.sensors.map((s) => s.name));
  for (const name of domainSensors.filter((n) => !seen.has(n))) console.log(`  ${name.padEnd(24)} never ran`);

  console.log("\nTools:");
  for (const t of a.tools) {
    console.log(`  ${t.name.padEnd(24)} calls ${t.calls}  errors ${pct(t.errorRate)}  timeouts ${t.timeouts}  avg ${Math.round(t.avgLatencyMs)}ms`);
  }
}
