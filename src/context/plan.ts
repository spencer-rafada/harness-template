/**
 * Module: context — plan recitation (Manus todo.md) and sprint contracts (Anthropic).
 * The agent writes and updates a plan. Each update lands at the END of the context, where
 * attention is strongest, so long tasks stay on track. Acceptance criteria say what "done"
 * means; inferential sensors judge the answer against them.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Plan } from "../core/types.js";
import { defineTool } from "../tools/registry.js";

export interface PlanHolder {
  plan?: Plan;
}

export function updatePlanTool(holder: PlanHolder, runDir: string) {
  return defineTool({
    name: "update_plan",
    description:
      "Write or update your plan: the steps and the acceptance criteria (what a correct final answer must do). " +
      "Call it at the start, then again whenever a step changes status. Send the full plan each time.",
    input: z.object({
      steps: z
        .array(z.object({ step: z.string(), status: z.enum(["todo", "doing", "done"]) }))
        .min(1)
        .describe("All steps, in order, with their status"),
      acceptanceCriteria: z
        .array(z.string())
        .min(1)
        .describe("Checkable statements a correct final answer must satisfy"),
    }),
    readOnly: true,
    async run(plan) {
      holder.plan = plan;
      writeFileSync(join(runDir, "plan.json"), JSON.stringify(plan, null, 2));
      return renderPlan(plan);
    },
  });
}

export function renderPlan(plan: Plan): string {
  const mark = { todo: "[ ]", doing: "[~]", done: "[x]" } as const;
  return [
    "Current plan:",
    ...plan.steps.map((s) => `${mark[s.status]} ${s.step}`),
    "Acceptance criteria:",
    ...plan.acceptanceCriteria.map((c) => `- ${c}`),
  ].join("\n");
}

export const PLAN_REQUIRED_NOTE =
  "Before using any other tool, call update_plan with your steps and acceptance criteria.";
