/**
 * Self-improvement, human in the loop (LangChain trace analyzer; OpenAI "find the missing
 * capability"; Agentic Harness Engineering paper).
 *
 * A model reads the analysis + failing traces and PROPOSES harness changes: new guide lines,
 * sensors, tool fixes, eval cases — and parts to remove. It never edits files. You review
 * and apply (the ratchet), then rerun evals to confirm. Watch for overfitting to one case.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentConfig, ModelProvider } from "../core/types.js";
import type { Analysis } from "./analyze.js";

const SYSTEM = `You improve an agent harness. You get an error analysis, the current harness (instructions, tools, sensors),
and excerpts of failing runs. Propose the smallest changes that would have prevented the most common failures.

Rules:
- Fix causes, not single cases. Do not overfit to one task.
- Prefer, in order: a better tool or tool error message; a computational sensor; a short instruction line; a skill.
- Every proposal cites evidence (run ids) and says how to verify it (an eval case to add).
- Also propose REMOVALS: instructions that never matter, sensors that never fire, unused tools.
- Output markdown: "## Proposal N: <title>" with Evidence, Change (exact text or code sketch), Verify, Risk.`;

export async function proposeImprovements(opts: {
  provider: ModelProvider;
  agent: AgentConfig;
  analysis: Analysis;
  runsDir?: string;
  maxRuns?: number;
}): Promise<string> {
  const runsDir = resolve(opts.runsDir ?? ".runs");
  const excerpts = opts.analysis.failingRuns
    .slice(-(opts.maxRuns ?? 6))
    .map((r) => `### Run ${r.runId} (${r.status}: ${r.cause})\nTask: ${r.task}\n${traceExcerpt(join(runsDir, r.runId, "trace.jsonl"))}`)
    .join("\n\n");

  const harness = [
    `Instructions:\n${opts.agent.instructions}`,
    `Tools:\n${opts.agent.tools.map((t) => `- ${t.name}: ${t.description}`).join("\n")}`,
    `Sensors:\n${opts.agent.sensors.map((s) => `- ${s.name} (${s.kind})`).join("\n")}`,
  ].join("\n\n");

  const res = await opts.provider.complete({
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `# Analysis\n${JSON.stringify({ ...opts.analysis, failingRuns: undefined }, null, 2)}\n\n# Current harness\n${harness}\n\n# Failing runs\n${excerpts || "(none)"}`,
          },
        ],
      },
    ],
    tools: [],
    maxTokens: 4_000,
  });
  const text = res.content.map((p) => (p.type === "text" ? p.text : "")).join("");

  const dir = join(runsDir, "improve");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${opts.agent.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, `# Harness improvement proposals: ${opts.agent.name}\n\nReview each proposal. Apply, then rerun evals.\n\n${text}\n`);
  return file;
}

function traceExcerpt(file: string): string {
  if (!existsSync(file)) return "(no trace)";
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => ["model_call", "tool_call", "sensor", "loop_detected", "budget_exceeded", "error", "policy_denied"].includes(e.type))
    .map((e) => {
      if (e.type === "model_call") return `model: ${e.cutOff ? "(cut off before it answered)" : (e.text ?? "(tool calls)")}`;
      if (e.type === "tool_call") return `tool ${e.name}(${JSON.stringify(e.input).slice(0, 200)}) ${e.isError ? "ERROR" : "ok"}: ${String(e.outputPreview).slice(0, 200)}`;
      if (e.type === "sensor") return `sensor ${e.name}: ${e.pass ? "pass" : `FAIL — ${e.feedback}`}`;
      return `${e.type}: ${e.reason ?? e.message ?? e.name ?? ""}`;
    })
    .join("\n")
    .slice(0, 6_000);
}
