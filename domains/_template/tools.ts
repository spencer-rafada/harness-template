/**
 * Module: tools — tools only THIS domain needs. Tools every domain needs go in shared/tools.ts.
 * - Few, focused tools beat many overlapping ones.
 * - Name and describe each tool so a new teammate would know when to use it.
 * - Return errors that say how to fix the problem.
 * - Prefer a well-known CLI or API the model already knows over a custom wrapper.
 * - Mark tools readOnly: true when they can't change anything (skips the policy check).
 *
 * Tools from an MCP server: see src/tools/mcp.ts (connectMcp) — only connect servers you trust.
 */
import { z } from "zod";
import { defineTool } from "../../src/index.js";

export const exampleLookup = defineTool({
  name: "lookup", // TODO: rename
  description: "TODO: what it does, when to use it, and one example input.",
  input: z.object({
    query: z.string().describe("TODO: describe the field"),
  }),
  readOnly: true,
  async run({ query }) {
    // TODO: call your data source. Return compact JSON with the sample size / source.
    return JSON.stringify({ query, results: [], note: "Replace this stub." });
  },
});

export const tools = [exampleLookup];
