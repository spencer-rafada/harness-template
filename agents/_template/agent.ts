/**
 * Agent template. Copy with:  npm run new-agent -- my-agent
 * An agent = one agent job in this product. It gets everything in shared/ plus its own parts.
 *
 * Fill in each TODO, in this order (see docs/new-agent-checklist.md):
 *   1. Task spec    -> evals/cases.json (write 5–20 real tasks FIRST)
 *   2. Tools        -> tools.ts (agent-only tools; shared ones come from shared/)
 *   3. Sandbox      -> policy below
 *   4. Context      -> instructions.md, skills/
 *   5. Verification -> sensors.ts
 *   6. Budgets      -> below
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentConfig } from "../../src/index.js";
// import { countsMatchMarks, fillClaims } from "../../src/index.js"; // for the examples below
import { sharedInstructions, sharedPolicy, sharedSensors, sharedTools } from "../../shared/index.js";
import { tools } from "./tools.js";
import { sensors } from "./sensors.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export const agent: AgentConfig = {
  name: "__AGENT_NAME__",
  // One line: what this agent does. Shown in the API, MCP tools, and chat surfaces.
  description: "TODO: what this agent does and when to use it.",
  instructions: `${sharedInstructions}\n\n${readFileSync(here("./instructions.md"), "utf8")}`,
  tools: [...sharedTools, ...tools],
  sensors: [...sharedSensors, ...sensors],
  skillsDir: here("./skills"),
  // Runs before every tool that is not marked readOnly. Add stricter rules with combine(...),
  // e.g. combine(sharedPolicy, askFor([{ tool: "send_email", reason: "Sends to a customer" }])).
  policy: sharedPolicy,
  // "optional" adds an update_plan tool; "required" = plan + acceptance criteria before acting.
  planning: "off",
  // Deterministic code around the model. Keep it silent unless it changes what the agent should do.
  hooks: {
    // onStart: () => "Facts the agent should know up front (data freshness, user's team, ...)",
    // beforeFinish: (_ctx, answer) => (answer.includes("TBD") ? "Remove placeholders." : undefined),
    // The run's structured output (result.output over HTTP). Return only what API callers should see.
    // `run` is your own code: it runs one count object over your data. In sensors.ts, use groundedClaims({ run })
    // in place of groundedNumbers, which reads the 10 in {c10} as an ungrounded number.
    // onFinish: async (_ctx, answer, toolRecords) => {
    //   const { text, counted } = await fillClaims(answer, toolRecords, { run });
    //   return { output: { text, counted } };
    // },
  },
  // TODO: tune after reading a few traces. Small budgets surface problems early.
  budgets: { maxSteps: 20, maxVerifyRetries: 2 },
  evalsFile: here("./evals/cases.json"),
  // Checks a case can name with { "type": "custom", "name": "marks" }.
  // evalChecks: {
  //   marks: countsMatchMarks({
  //     file: here("./evals/marks.json"), // { "<case id>": { "went_b": "3 of 3" } }
  //     counts: (result) => ({ went_b: (result.output as { text: string }).text.match(/\d+ of \d+/)?.[0] ?? "no count" }),
  //   }),
  // },
};

export default agent;
