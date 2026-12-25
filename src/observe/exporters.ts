/**
 * Send trace events to the tools you already use. Plug into `onEvent` (per run, per agent
 * via hooks.onEvent, or for every run in a surface via RunManager's onEvent).
 *
 * - jsonLogExporter: one JSON line per event to stdout — most hosts (Vercel, Fly, Railway,
 *   Cloud Run, Datadog, Grafana Loki) index these automatically.
 * - otelExporter: OpenTelemetry spans (GenAI semantic conventions). Configure the OTel SDK
 *   and an exporter (OTLP to Honeycomb, Grafana, Langfuse, Datadog, Jaeger...) in your app.
 */
import { SpanStatusCode, context, trace, type Span, type Tracer } from "@opentelemetry/api";

type Ev = Record<string, any>;

export function jsonLogExporter(write: (line: string) => void = (l) => console.log(l)) {
  return (e: Ev) => write(JSON.stringify({ level: e.type === "error" ? "error" : "info", source: "harness", ...e }));
}

export function otelExporter(opts: { tracer?: Tracer; serviceName?: string } = {}) {
  const tracer = opts.tracer ?? trace.getTracer(opts.serviceName ?? "harness");
  const roots = new Map<string, Span>();

  return (e: Ev) => {
    const runId = String(e.runId ?? "");
    if (e.type === "run_start") {
      const span = tracer.startSpan(`invoke_agent ${e.agent}`, {
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": e.agent,
          "harness.run_id": runId,
          "harness.provider": e.provider,
          "harness.depth": e.depth ?? 0,
        },
      });
      roots.set(runId, span);
      return;
    }
    const root = roots.get(runId);
    if (!root) return;
    const ctx = trace.setSpan(context.active(), root);
    const now = Date.now();

    if (e.type === "model_call") {
      const span = tracer.startSpan(
        `chat ${e.provider}`,
        {
          startTime: now - (e.latencyMs ?? 0),
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.request.model": e.provider,
            // A cut-off call has no token counts. Leave them out: 0 would read as free.
            ...(e.cutOff
              ? { "harness.cut_off": true }
              : {
                  "gen_ai.usage.input_tokens": e.inputTokens ?? 0,
                  "gen_ai.usage.output_tokens": e.outputTokens ?? 0,
                  "gen_ai.usage.cache_read_input_tokens": e.cachedInputTokens ?? 0,
                  "gen_ai.usage.cache_creation_input_tokens": e.cacheWriteInputTokens ?? 0,
                  "gen_ai.response.finish_reasons": [String(e.stopReason)],
                }),
            "harness.step": e.step,
          },
        },
        ctx,
      );
      span.end(now);
    } else if (e.type === "tool_call") {
      const span = tracer.startSpan(
        `execute_tool ${e.name}`,
        {
          startTime: now - (e.latencyMs ?? 0),
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": e.name,
            "harness.step": e.step,
            "harness.offloaded": Boolean(e.offloaded),
            "harness.timed_out": Boolean(e.timedOut),
          },
        },
        ctx,
      );
      if (e.isError) span.setStatus({ code: SpanStatusCode.ERROR, message: String(e.outputPreview ?? "").slice(0, 200) });
      span.end(now);
    } else if (e.type === "run_end") {
      root.setAttributes({
        "harness.status": e.status,
        "harness.steps": e.steps,
        "gen_ai.usage.input_tokens": e.inputTokens,
        "gen_ai.usage.output_tokens": e.outputTokens,
        "harness.cost_usd": e.costUsd ?? 0,
      });
      if (e.status !== "completed") root.setStatus({ code: SpanStatusCode.ERROR, message: String(e.status) });
      root.end();
      roots.delete(runId);
    } else {
      // sensors, loops, approvals, warnings, compaction, policy denials, errors
      root.addEvent(String(e.type), flatten(e));
    }
  };
}

function flatten(e: Ev): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === "ts" || k === "runId" || v === undefined) continue;
    out[`harness.${k}`] = typeof v === "object" ? JSON.stringify(v).slice(0, 500) : (v as string | number | boolean);
  }
  return out;
}
