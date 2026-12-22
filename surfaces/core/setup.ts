/**
 * Builds a RunManager from env + the agents/ folder. Every surface entry point uses this,
 * so they all share one configuration.
 *
 *   HARNESS_RUNTIME            default runtime (native | claude-agent-sdk | openai-agents)
 *   HARNESS_ALLOWED_RUNTIMES   runtimes a caller may pick (comma list). Default: just the default.
 *   HARNESS_MAX_COST_PER_RUN_USD, HARNESS_MAX_STEPS_PER_RUN, HARNESS_MAX_SECONDS_PER_RUN   server-side caps
 *   HARNESS_PRICE_INPUT_PER_MTOK, HARNESS_PRICE_OUTPUT_PER_MTOK   native needs both for a cost cap
 *   HARNESS_MAX_QUESTIONS_PER_WEEK   ceiling for the cap in a request's weeklyBudget
 *   HARNESS_MAX_CONCURRENT_RUNS, HARNESS_MAX_REQUESTS_PER_MINUTE   HTTP server only, per API key
 *   HARNESS_KEEP_RUNS_DAYS     HTTP server only: deletes run folders older than this many days. Blank = keep all
 *   HARNESS_LOG=json           structured logs to stdout
 *   HARNESS_OTEL=1             OpenTelemetry spans (configure the OTel SDK in your process)
 */
import { existsSync } from "node:fs";
import type { Budgets } from "../../src/core/types.js";
import { loadAllAgents } from "../../src/core/agents.js";
import { pricingFromEnv, type Pricing } from "../../src/providers/index.js";
import { costCapProblem, createRuntime } from "../../src/runtimes/index.js";
import type { AgentRuntime } from "../../src/runtimes/types.js";
import { jsonLogExporter, otelExporter } from "../../src/observe/exporters.js";
import { HttpishError, RunManager, type RunListener } from "./run-manager.js";

export async function createManagerFromEnv(): Promise<RunManager> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const agents = await loadAllAgents();
  const defaultRuntime = process.env.HARNESS_RUNTIME || "native";
  const allowed = new Set((process.env.HARNESS_ALLOWED_RUNTIMES || defaultRuntime).split(",").map((s) => s.trim()));
  const caps = runCapsFromEnv();
  const pricing = pricingFromEnv();
  if (caps.maxCostUsd !== undefined) checkCostCap(allowed, pricing);
  const cache = new Map<string, AgentRuntime>();

  const exporters: RunListener[] = [];
  if (process.env.HARNESS_LOG === "json") exporters.push(jsonLogExporter());
  if (process.env.HARNESS_OTEL === "1") exporters.push(otelExporter());

  return new RunManager({
    agents,
    caps,
    pricing,
    maxQuestionsPerWeek: questionsPerWeekCap(process.env.HARNESS_MAX_QUESTIONS_PER_WEEK),
    runtimeFor: async (name) => {
      const pick = name ?? defaultRuntime;
      if (!allowed.has(pick)) throw new HttpishError(400, `Runtime "${pick}" is not allowed. Allowed: ${[...allowed].join(", ")}`);
      if (!cache.has(pick)) cache.set(pick, await createRuntime(pick));
      return cache.get(pick)!;
    },
    onEvent: exporters.length ? (e) => exporters.forEach((x) => x(e)) : undefined,
  });
}

/** Every runtime a caller may pick must be able to enforce the server's cost cap. Goes by name, so no runtime is created. */
function checkCostCap(allowed: Set<string>, pricing: Pricing | undefined) {
  for (const name of allowed) {
    const problem = name && costCapProblem(name, pricing);
    if (problem) {
      throw new Error(
        `HARNESS_MAX_COST_PER_RUN_USD is set, but an allowed runtime can't enforce it. ${problem} ` +
          `Allowed runtimes come from HARNESS_ALLOWED_RUNTIMES, or HARNESS_RUNTIME when that is blank.`,
      );
    }
  }
}

/** The per-run caps. A blank setting is left out. */
export function runCapsFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<Budgets> {
  const caps: Partial<Budgets> = {};
  const cost = limitSetting("HARNESS_MAX_COST_PER_RUN_USD", env.HARNESS_MAX_COST_PER_RUN_USD, isAboveZero, "a number above 0, or blank for no cap");
  const steps = limitSetting("HARNESS_MAX_STEPS_PER_RUN", env.HARNESS_MAX_STEPS_PER_RUN, isWholeFromOne, "a whole number of 1 or more, or blank for no cap");
  const seconds = limitSetting("HARNESS_MAX_SECONDS_PER_RUN", env.HARNESS_MAX_SECONDS_PER_RUN, isWholeFromOne, "a whole number of 1 or more, or blank for no cap");
  if (cost !== undefined) caps.maxCostUsd = cost;
  if (steps !== undefined) caps.maxSteps = steps;
  if (seconds !== undefined) caps.maxWallClockMs = seconds * 1000;
  return caps;
}

/** The HTTP server's limits per API key. Call it after `createManagerFromEnv`, which loads `.env`. */
export function httpLimitsFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const rule = (fallback: number) => `a whole number of 1 or more, or blank for the default of ${fallback}`;
  return {
    maxConcurrentRunsPerKey: limitSetting("HARNESS_MAX_CONCURRENT_RUNS", env.HARNESS_MAX_CONCURRENT_RUNS, isWholeFromOne, rule(3)) ?? 3,
    maxRequestsPerMinutePerKey: limitSetting("HARNESS_MAX_REQUESTS_PER_MINUTE", env.HARNESS_MAX_REQUESTS_PER_MINUTE, isWholeFromOne, rule(60)) ?? 60,
  };
}

/** How many days the HTTP server keeps a run folder. Blank = undefined: keep every folder. Call it after `createManagerFromEnv`, which loads `.env`. */
export function keepRunsDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  return limitSetting("HARNESS_KEEP_RUNS_DAYS", env.HARNESS_KEEP_RUNS_DAYS, isWholeFromOne, "a whole number of 1 or more, or blank to keep every run");
}

/** Blank = no server cap. Digits only; 0 is allowed. */
export function questionsPerWeekCap(value: string | undefined): number | undefined {
  return limitSetting("HARNESS_MAX_QUESTIONS_PER_WEEK", value, (v) => /^\d+$/.test(v), "a whole number, or blank for no cap");
}

const isWholeFromOne = (v: string) => Number.isInteger(Number(v)) && Number(v) >= 1;
const isAboveZero = (v: string) => Number.isFinite(Number(v)) && Number(v) > 0;

/** Blank = undefined. A value that fails `ok` throws an error naming the setting. */
function limitSetting(name: string, value: string | undefined, ok: (v: string) => boolean, rule: string): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (!ok(v)) throw new Error(`${name} must be ${rule}. Got "${v}".`);
  return Number(v);
}
