/**
 * Module: observability.
 * Append-only JSONL trace per run. Read traces to find failure modes; that is where
 * most harness improvements come from.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export type TraceEvent =
  | { type: "run_start"; domain: string; provider: string; task: string }
  | { type: "model_call"; step: number; latencyMs: number; inputTokens: number; outputTokens: number; cachedInputTokens?: number; stopReason: string; text?: string }
  | { type: "tool_call"; step: number; name: string; input: unknown; isError: boolean; latencyMs: number; outputPreview: string; offloaded: boolean }
  | { type: "policy_denied"; step: number; name: string; reason: string }
  | { type: "loop_detected"; step: number; name: string; count: number }
  | { type: "sensor"; step: number; name: string; kind: string; pass: boolean; feedback?: string }
  | { type: "budget_exceeded"; step: number; reason: string }
  | { type: "run_end"; status: string; steps: number; inputTokens: number; outputTokens: number; costUsd?: number; durationMs: number }
  | { type: "error"; step: number; message: string };

export interface Tracer {
  file: string;
  emit(event: TraceEvent): void;
}

export function createTracer(runDir: string, opts: { echo?: boolean } = {}): Tracer {
  const file = join(runDir, "trace.jsonl");
  return {
    file,
    emit(event) {
      appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
      if (opts.echo) console.error(format(event));
    },
  };
}

function format(e: TraceEvent): string {
  switch (e.type) {
    case "model_call":
      return `  [step ${e.step}] model ${e.latencyMs}ms in=${e.inputTokens} out=${e.outputTokens} (${e.stopReason})`;
    case "tool_call":
      return `  [step ${e.step}] tool ${e.name} ${e.isError ? "ERROR" : "ok"} ${e.latencyMs}ms${e.offloaded ? " (offloaded)" : ""}`;
    case "sensor":
      return `  [step ${e.step}] sensor ${e.name}: ${e.pass ? "pass" : "FAIL"}`;
    case "loop_detected":
      return `  [step ${e.step}] loop detected on ${e.name} (x${e.count})`;
    case "policy_denied":
      return `  [step ${e.step}] policy denied ${e.name}: ${e.reason}`;
    case "budget_exceeded":
      return `  [step ${e.step}] budget exceeded: ${e.reason}`;
    case "run_end":
      return `  run ${e.status} in ${e.steps} steps, ${e.durationMs}ms`;
    default:
      return `  ${e.type}`;
  }
}
