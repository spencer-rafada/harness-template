/**
 * Builds a RunManager from env + the agents/ folder. Every surface entry point uses this,
 * so they all share one configuration.
 *
 *   HARNESS_RUNTIME            default runtime (native | claude-agent-sdk | openai-agents)
 *   HARNESS_ALLOWED_RUNTIMES   runtimes a caller may pick (comma list). Default: just the default.
 *   HARNESS_MAX_COST_PER_RUN_USD, HARNESS_MAX_STEPS_PER_RUN   server-side caps
 *   HARNESS_MAX_QUESTIONS_PER_WEEK   ceiling for the cap in a request's weeklyBudget
 *   HARNESS_LOG=json           structured logs to stdout
 *   HARNESS_OTEL=1             OpenTelemetry spans (configure the OTel SDK in your process)
 */
import { existsSync } from "node:fs";
import type { Budgets } from "../../src/core/types.js";
import { loadAllAgents } from "../../src/core/agents.js";
import { createRuntime } from "../../src/runtimes/index.js";
import type { AgentRuntime } from "../../src/runtimes/types.js";
import { jsonLogExporter, otelExporter } from "../../src/observe/exporters.js";
import { HttpishError, RunManager, type RunListener } from "./run-manager.js";

export async function createManagerFromEnv(): Promise<RunManager> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const agents = await loadAllAgents();
  const defaultRuntime = process.env.HARNESS_RUNTIME || "native";
  const allowed = new Set((process.env.HARNESS_ALLOWED_RUNTIMES || defaultRuntime).split(",").map((s) => s.trim()));
  const cache = new Map<string, AgentRuntime>();

  const caps: Partial<Budgets> = {};
  if (process.env.HARNESS_MAX_COST_PER_RUN_USD) caps.maxCostUsd = Number(process.env.HARNESS_MAX_COST_PER_RUN_USD);
  if (process.env.HARNESS_MAX_STEPS_PER_RUN) caps.maxSteps = Number(process.env.HARNESS_MAX_STEPS_PER_RUN);

  const exporters: RunListener[] = [];
  if (process.env.HARNESS_LOG === "json") exporters.push(jsonLogExporter());
  if (process.env.HARNESS_OTEL === "1") exporters.push(otelExporter());

  return new RunManager({
    agents,
    caps,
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

/** Blank = no server cap. Anything else that isn't a whole number throws, so a typo can't lift the cap. */
export function questionsPerWeekCap(value: string | undefined): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (!/^\d+$/.test(v)) throw new Error(`HARNESS_MAX_QUESTIONS_PER_WEEK must be a whole number, or blank for no cap. Got "${v}".`);
  return Number(v);
}
