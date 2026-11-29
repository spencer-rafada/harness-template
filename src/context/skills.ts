/**
 * Module: context (progressive disclosure).
 * Only skill names + descriptions go in the system prompt. The body loads when the agent asks.
 *
 * Layout: <skillsDir>/<skill-name>/SKILL.md
 *   ---
 *   name: my-skill
 *   description: When to use this skill, in one line.
 *   ---
 *   Body with the steps...
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defineTool } from "../tools/registry.js";

export interface Skill {
  name: string;
  description: string;
  body: string;
}

export function loadSkills(dir?: string): Skill[] {
  if (!dir || !existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    skills.push({
      name: meta.name ?? entry.name,
      description: meta.description ?? "",
      body: body.trim(),
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { meta, body: m[2] ?? "" };
}

export function loadSkillTool(skills: Skill[]) {
  return defineTool({
    name: "load_skill",
    description:
      "Load the full instructions for a skill listed in the system prompt. Call this before doing a task the skill covers.",
    input: z.object({ name: z.string().describe("Skill name from the list") }),
    readOnly: true,
    async run({ name }) {
      const skill = skills.find((s) => s.name === name);
      if (!skill)
        return {
          isError: true,
          output: `No skill named "${name}". Available: ${skills.map((s) => s.name).join(", ") || "none"}.`,
        };
      return skill.body;
    },
  });
}
