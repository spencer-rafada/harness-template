/**
 * Module: observability.
 * Append-only JSONL trace per run. Read traces to find failure modes; that is where
 * most harness improvements come from. `npm run analyze` summarizes them.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export type TraceEvent =
  | { type: "run_start"; agent: string; provider: string; task: string; resumed?: boolean; depth?: number }
  | { type: "model_call"; step: number; provider: string; latencyMs: number; inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number; stopReason: string; text?: string; cutOff?: undefined }
  /** A call stopped before it answered. It has no token counts: the provider never sent them, so they are unknown, not 0. */
  | { type: "model_call"; step: number; provider: string; latencyMs: number; cutOff: true }
  | { type: "tool_call"; step: number; name: string; input: unknown; isError: boolean; latencyMs: number; outputPreview: string; offloaded: boolean; timedOut?: boolean }
  | { type: "policy_denied"; step: number; name: string; reason: string }
  | { type: "approval"; step: number; name: string; approved: boolean; reason: string }
  | { type: "loop_detected"; step: number; name: string; count: number; kind: "same_input" | "same_tool" }
  | { type: "budget_warning"; step: number; reason: string }
  | { type: "compacted"; step: number; summarizedMessages: number; transcript: string }
  | { type: "hook_note"; step: number; hook: string; note: string }
  | { type: "sensor"; step: number; name: string; kind: string; pass: boolean; feedback?: string }
  | { type: "budget_exceeded"; step: number; reason: string }
  | { type: "run_end"; status: string; steps: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd?: number; durationMs: number }
  | { type: "error"; step: number; message: string };

export interface Tracer {
  file: string;
  emit(event: TraceEvent): void;
}

export function createTracer(
  runDir: string,
  opts: { runId?: string; echo?: boolean; onEvent?: (e: Record<string, unknown>) => void } = {},
): Tracer {
  const file = join(runDir, "trace.jsonl");
  return {
    file,
    emit(event) {
      const line = { ts: new Date().toISOString(), runId: opts.runId, ...event };
      appendFileSync(file, JSON.stringify(line) + "\n");
      if (opts.echo) console.error(format(event));
      opts.onEvent?.(line);
    },
  };
}

function format(e: TraceEvent): string {
  switch (e.type) {
    case "model_call":
      if (e.cutOff) return `  [step ${e.step}] model ${e.latencyMs}ms cut off, tokens unknown`;
      return `  [step ${e.step}] model ${e.latencyMs}ms in=${e.inputTokens} out=${e.outputTokens} cached=${e.cachedInputTokens ?? 0} (${e.stopReason})`;
    case "tool_call":
      return `  [step ${e.step}] tool ${e.name} ${e.isError ? (e.timedOut ? "TIMEOUT" : "ERROR") : "ok"} ${e.latencyMs}ms${e.offloaded ? " (offloaded)" : ""}`;
    case "sensor":
      return `  [step ${e.step}] sensor ${e.name}: ${e.pass ? "pass" : "FAIL"}`;
    case "loop_detected":
      return `  [step ${e.step}] loop (${e.kind}) on ${e.name} x${e.count}`;
    case "policy_denied":
      return `  [step ${e.step}] policy denied ${e.name}: ${e.reason}`;
    case "approval":
      return `  [step ${e.step}] approval ${e.name}: ${e.approved ? "approved" : "rejected"}`;
    case "budget_warning":
      return `  [step ${e.step}] budget warning: ${e.reason}`;
    case "compacted":
      return `  [step ${e.step}] compacted ${e.summarizedMessages} messages`;
    case "hook_note":
      return `  [step ${e.step}] hook ${e.hook} added a note`;
    case "budget_exceeded":
      return `  [step ${e.step}] budget exceeded: ${e.reason}`;
    case "run_end":
      return `  run ${e.status} in ${e.steps} steps, ${e.durationMs}ms`;
    default:
      return `  ${e.type}`;
  }
}
