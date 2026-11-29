/**
 * Loads agents from the agents/ folder by convention: agents/<name>/agent.ts exports `agent`.
 * Used by the CLI and every surface, so they all see the same agents.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentConfig } from "./types.js";

export async function loadAgent(name: string, dir = "agents"): Promise<AgentConfig> {
  const file = resolve(dir, name, "agent.ts");
  if (!existsSync(file)) throw new Error(`No agent at ${dir}/${name}/agent.ts`);
  const mod = await import(pathToFileURL(file).href);
  return (mod.agent ?? mod.default) as AgentConfig;
}

/** Every agent except the _template, keyed by name. */
export async function loadAllAgents(dir = "agents"): Promise<Record<string, AgentConfig>> {
  if (!existsSync(dir)) return {};
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_") && existsSync(join(dir, d.name, "agent.ts")))
    .map((d) => d.name)
    .sort();
  const out: Record<string, AgentConfig> = {};
  for (const n of names) out[n] = await loadAgent(n, dir);
  return out;
}
