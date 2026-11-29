/**
 * Module: tools.
 * - Define tools with zod (validated input, JSON Schema for free).
 * - Errors are written for the model: what went wrong + how to fix it.
 */
import { z } from "zod";
import type { Tool, ToolContext, ToolOutput, ToolSpec } from "../core/types.js";

export function defineTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  input: S;
  readOnly?: boolean;
  timeoutMs?: number;
  run(input: z.infer<S>, ctx: ToolContext): Promise<string | ToolOutput>;
}): Tool<z.infer<S>> {
  return def as unknown as Tool<z.infer<S>>;
}

export function toSpec(tool: Tool): ToolSpec {
  let schema: Record<string, unknown>;
  if (tool.input) {
    schema = z.toJSONSchema(tool.input) as Record<string, unknown>;
    delete schema.$schema;
  } else {
    schema = tool.jsonSchema ?? { type: "object", properties: {} };
  }
  return { name: tool.name, description: tool.description, inputSchema: schema };
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const t of tools) this.add(t);
  }

  add(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  specs(): ToolSpec[] {
    // Stable order keeps the prompt prefix stable (better caching).
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name)).map(toSpec);
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  /** Validates input and runs the tool. Never throws: failures come back as teaching errors. */
  async execute(
    name: string,
    rawInput: unknown,
    ctx: ToolContext,
    defaultTimeoutMs = 60_000,
  ): Promise<ToolOutput & { timedOut?: boolean }> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        isError: true,
        output: `Unknown tool "${name}". Available tools: ${this.names().join(", ")}.`,
      };
    }

    let input: unknown = rawInput;
    if (tool.input) {
      const parsed = tool.input.safeParse(rawInput);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("\n");
        return {
          isError: true,
          output: `Invalid input for "${name}". Fix these fields and call it again:\n${issues}`,
        };
      }
      input = parsed.data;
    }

    const timeoutMs = tool.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([tool.run(input, { ...ctx, signal: controller.signal }), timeout]);
      if (result === "timeout") {
        return {
          isError: true,
          timedOut: true,
          output: `Tool "${name}" timed out after ${timeoutMs}ms. Narrow the request (smaller range, fewer rows) or try another approach.`,
        };
      }
      return typeof result === "string" ? { output: result } : result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        output: `Tool "${name}" failed: ${message}\nCheck the input, or try a different approach.`,
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
