/**
 * Sub-agents as context firewalls (HumanLayer, Trivedy).
 * The parent sends a task; the sub-agent works in its own context and returns only a short,
 * cited answer. Use them for research-heavy subtasks, not as personas ("frontend agent").
 */
import { z } from "zod";
import type { DomainConfig, ModelProvider, Tool } from "../core/types.js";
import { runAgent } from "../core/loop.js";
import { defineTool } from "./registry.js";

export function subagentTool(opts: {
  name: string;
  description: string;
  domain: DomainConfig;
  /** Defaults to the parent's provider. A cheaper model often works well here. */
  provider?: ModelProvider;
  /** Max nesting. Deep chains become a "telephone game". Default 1. */
  maxDepth?: number;
}): Tool {
  return defineTool({
    name: opts.name,
    description: `${opts.description} Returns a short answer with sources. Give it a complete, self-contained task.`,
    input: z.object({ task: z.string().min(10).describe("A complete, self-contained task for the sub-agent") }),
    readOnly: true,
    async run({ task }, ctx) {
      const depth = (ctx.depth ?? 0) + 1;
      if (depth > (opts.maxDepth ?? 1)) {
        return { isError: true, output: "Sub-agent depth limit reached. Do this step yourself." };
      }
      const provider = opts.provider ?? ctx.provider;
      if (!provider) return { isError: true, output: "No provider available for the sub-agent." };
      const result = await runAgent({ provider, domain: opts.domain, task, runsDir: ctx.runsDir, depth, signal: ctx.signal });
      return {
        isError: result.status !== "completed",
        output: JSON.stringify({ status: result.status, answer: result.answer, subRunId: result.runId, reason: result.reason }),
      };
    },
  });
}
