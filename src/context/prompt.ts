/**
 * Module: context.
 * Builds the system prompt. Keep it STABLE across turns and runs:
 * no timestamps, no run ids, deterministic order. That keeps prompt caching effective.
 * Put changing information (the task, dates) in the user message instead.
 */
import type { Skill } from "./skills.js";

const CORE_RULES = `You are an agent running inside a harness.
- Use tools to get facts. Do not guess numbers or facts you can look up.
- If a tool returns an error, read it, fix the input, or change approach. Do not repeat the same failing call.
- When the task is done, reply with the final answer only (no tool calls).
- Your final answer will be checked. If a check fails, you will get feedback; fix the issue and answer again.`;

export function buildSystemPrompt(opts: { domainName: string; instructions: string; skills: Skill[] }): string {
  const parts = [CORE_RULES, `# Domain: ${opts.domainName}\n\n${opts.instructions.trim()}`];
  if (opts.skills.length) {
    const list = opts.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
    parts.push(`# Skills\nLoad a skill with the load_skill tool when the task matches it.\n${list}`);
  }
  return parts.join("\n\n");
}
