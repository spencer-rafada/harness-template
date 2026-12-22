/**
 * A computational sensor for the harness itself (HumanLayer, OpenAI: lint what agents read).
 * Run in CI: `npm run lint:harness`. Errors fail the build; warnings don't.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "../core/types.js";
import { loadSkills } from "../context/skills.js";
import { loadCases, missingEvalCheck } from "../evals/runner.js";
import { toSpec } from "../tools/registry.js";

export interface LintIssue {
  level: "error" | "warn";
  agent: string;
  message: string;
}

export function lintAgent(agent: AgentConfig, opts: { isTemplate?: boolean } = {}): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (level: LintIssue["level"], message: string) => issues.push({ level, agent: agent.name, message });

  // Instructions: short and hand-written (HumanLayer: <60 lines; ETH study: generated files hurt).
  const lines = agent.instructions.split("\n").filter((l) => l.trim()).length;
  if (lines > 60) add("error", `instructions are ${lines} lines (max 60). Move procedures into skills.`);
  else if (lines > 40) add("warn", `instructions are ${lines} lines. Aim for under 40.`);
  if (!opts.isTemplate && /\bTODO\b/.test(agent.instructions)) add("error", "instructions still contain TODO.");

  // Description: surfaces (API, MCP, chat) show it; MCP clients use it to decide when to call.
  if (!agent.description || agent.description.trim().length < 20) add("warn", "add a one-line description (shown in surfaces and MCP).");
  else if (!opts.isTemplate && /\bTODO\b/.test(agent.description)) add("error", "description still contains TODO.");

  // Tools: few, named clearly, described well.
  const names = new Set<string>();
  for (const tool of agent.tools) {
    if (names.has(tool.name)) add("error", `duplicate tool name ${tool.name}`);
    names.add(tool.name);
    if (!/^[a-z][a-z0-9_]*(__[a-z0-9_]+)?$/.test(tool.name)) add("warn", `tool ${tool.name}: use snake_case names`);
    if (tool.description.trim().length < 30) add("error", `tool ${tool.name}: description too short — say what it does, when to use it, and an example.`);
    if (!opts.isTemplate && /\bTODO\b/.test(tool.description)) add("error", `tool ${tool.name}: description still contains TODO.`);
    try {
      toSpec(tool);
    } catch (err) {
      add("error", `tool ${tool.name}: input schema can't be converted to JSON Schema (${String(err)})`);
    }
  }
  if (agent.tools.length > 20) add("warn", `${agent.tools.length} tools. Ten focused tools beat fifty overlapping ones; consider sub-agents.`);

  // Sensors: at least one, prefer computational.
  if (!agent.sensors.length) add("error", "no sensors. Add at least one computational check.");
  else if (!agent.sensors.some((s) => s.kind === "computational")) add("warn", "only inferential sensors. Add a computational check first.");

  // Skills: each needs a description (it is all the model sees until loaded).
  for (const s of loadSkills(agent.skillsDir)) {
    if (s.description.length < 20) add("error", `skill ${s.name}: description too short — it decides when the skill loads.`);
    if (!opts.isTemplate && /\bTODO\b/.test(s.description + s.body)) add("error", `skill ${s.name}: still contains TODO.`);
  }

  // Evals: the task spec.
  if (!agent.evalsFile || !existsSync(agent.evalsFile)) add("error", "no evals file. Write eval cases first.");
  else {
    try {
      const cases = loadCases(agent.evalsFile);
      const ids = new Set<string>();
      for (const c of cases) {
        if (ids.has(c.id)) add("error", `duplicate eval id ${c.id}`);
        ids.add(c.id);
        for (const check of c.checks) {
          const missing = check.type === "custom" && missingEvalCheck(agent, check.name);
          if (missing) add("error", `eval case ${c.id}: ${missing}`);
        }
      }
      if (!opts.isTemplate && cases.length < 5) add("warn", `${cases.length} eval cases. Aim for 5–20 real tasks, including edge cases.`);
      if (!opts.isTemplate && !cases.some((c) => c.tags?.includes("smoke"))) add("warn", 'no eval case tagged "smoke". Tag 2–5 fast, important cases; CI runs them on every pull request.');
      if (!opts.isTemplate && cases.some((c) => /\bTODO\b/.test(c.task))) add("error", "eval cases still contain TODO.");
    } catch (err) {
      add("error", `evals file is invalid: ${err instanceof Error ? err.message.slice(0, 200) : err}`);
    }
  }

  // Budgets: retries should stay small (Stripe: returns diminish).
  if ((agent.budgets?.maxVerifyRetries ?? 2) > 3) add("warn", "maxVerifyRetries > 3. Returns diminish; send it to a human instead.");
  return issues;
}

export function listAgents(dir = "agents"): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "agent.ts")))
    .map((d) => d.name)
    .sort();
}
