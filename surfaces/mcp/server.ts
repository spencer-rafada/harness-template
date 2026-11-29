/**
 * Surface: MCP server. Claude, Cursor, Codex, or any MCP client can use your agents as tools.
 * Each agent becomes a tool named `ask_<agent>` that takes a task and returns the checked answer.
 *
 * Run over stdio:  npm run serve:mcp
 * Claude Code:     claude mcp add my-product -- npx tsx surfaces/mcp/server.ts
 *
 * There is no human in this channel to approve risky actions, so "ask" policies are denied
 * unless you pass an approver.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { RunManager } from "../core/run-manager.js";

export function createMcpServer(manager: RunManager, opts: { name?: string; version?: string } = {}) {
  const server = new McpServer({ name: opts.name ?? "harness", version: opts.version ?? "1.0.0" });

  for (const a of manager.listAgents()) {
    server.registerTool(
      `ask_${a.name.replace(/[^a-zA-Z0-9_]/g, "_")}`,
      {
        description: `${a.description || `Runs the ${a.name} agent.`} Give a complete, self-contained task. Returns a checked answer.`,
        inputSchema: { task: z.string().min(1).describe("The complete task for the agent") },
      },
      async ({ task }) => {
        const { runId, done } = await manager.start({ agent: a.name, task, user: "mcp" });
        const r = await done;
        const ok = r.status === "completed";
        return {
          isError: !ok,
          content: [
            {
              type: "text" as const,
              text: ok ? r.answer : `The agent did not finish (${r.status}): ${r.reason ?? ""}\nPartial answer: ${r.answer}`,
            },
          ],
          _meta: { runId, steps: r.steps, costUsd: r.costUsd },
        };
      },
    );
  }
  return server;
}

// Entry point when run directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { createManagerFromEnv } = await import("../core/setup.js");
  const server = createMcpServer(await createManagerFromEnv());
  await server.connect(new StdioServerTransport());
}
