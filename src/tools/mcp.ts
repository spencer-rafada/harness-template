/**
 * Module: tools (adapter).
 * Load tools from an MCP server so the loop stays tool-agnostic.
 *
 * Warning: tool descriptions go straight into the prompt. Only connect MCP servers you trust,
 * and expose only the tools the domain needs (use `allow`).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "../core/types.js";

export interface McpServerConfig {
  /** Prefix added to tool names, e.g. "github" -> "github__create_issue". */
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Only these tools are exposed. Keep the tool set small. */
  allow?: string[];
  /** Mark tools as read-only (skips the policy check). */
  readOnly?: string[];
}

export interface McpConnection {
  tools: Tool[];
  close(): Promise<void>;
}

export async function connectMcp(cfg: McpServerConfig): Promise<McpConnection> {
  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args ?? [],
    env: cfg.env,
  });
  const client = new Client({ name: "harness-template", version: "0.1.0" });
  await client.connect(transport);

  const { tools: listed } = await client.listTools();
  const allowed = cfg.allow ? listed.filter((t) => cfg.allow!.includes(t.name)) : listed;

  const tools: Tool[] = allowed.map((t) => ({
    name: `${cfg.name}__${t.name}`,
    description: t.description ?? "",
    jsonSchema: t.inputSchema as Record<string, unknown>,
    readOnly: cfg.readOnly?.includes(t.name) ?? false,
    async run(input: unknown) {
      const res = await client.callTool({
        name: t.name,
        arguments: (input ?? {}) as Record<string, unknown>,
      });
      const content = Array.isArray(res.content) ? res.content : [];
      const text = content
        .map((c: any) => (c?.type === "text" ? c.text : JSON.stringify(c)))
        .join("\n");
      return { output: text, isError: Boolean(res.isError) };
    },
  }));

  return { tools, close: () => client.close() };
}
