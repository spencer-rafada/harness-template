/**
 * Create a new agent from agents/_template.
 *   npm run new-agent -- my-agent
 */
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const name = process.argv[2];
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
  console.error("Usage: npm run new-agent -- my-agent   (lowercase letters, numbers, dashes)");
  process.exit(1);
}

const target = join("agents", name);
if (existsSync(target)) {
  console.error(`agents/${name} already exists`);
  process.exit(1);
}

cpSync(join("agents", "_template"), target, { recursive: true });
const agentFile = join(target, "agent.ts");
writeFileSync(agentFile, readFileSync(agentFile, "utf8").replace("__AGENT_NAME__", name));

console.log(`Created agents/${name}

Next steps (docs/new-agent-checklist.md):
  1. Write 5–20 real tasks in agents/${name}/evals/cases.json
  2. Build the tools in agents/${name}/tools.ts
  3. Write short instructions in agents/${name}/instructions.md
  4. Add sensors in agents/${name}/sensors.ts
  5. Run: npm run eval -- --agent ${name}`);
