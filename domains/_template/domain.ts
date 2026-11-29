/**
 * Domain template. Copy with:  npm run new-domain -- my-domain
 * A domain = one agent job in this product. It gets everything in shared/ plus its own parts.
 *
 * Fill in each TODO, in this order (see docs/new-domain-checklist.md):
 *   1. Task spec    -> evals/cases.json (write 5–20 real tasks FIRST)
 *   2. Tools        -> tools.ts (domain-only tools; shared ones come from shared/)
 *   3. Sandbox      -> policy below
 *   4. Context      -> instructions.md, skills/
 *   5. Verification -> sensors.ts
 *   6. Budgets      -> below
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DomainConfig } from "../../src/index.js";
import { sharedInstructions, sharedPolicy, sharedSensors, sharedTools } from "../../shared/index.js";
import { tools } from "./tools.js";
import { sensors } from "./sensors.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export const domain: DomainConfig = {
  name: "__DOMAIN_NAME__",
  instructions: `${sharedInstructions}\n\n${readFileSync(here("./instructions.md"), "utf8")}`,
  tools: [...sharedTools, ...tools],
  sensors: [...sharedSensors, ...sensors],
  skillsDir: here("./skills"),
  // Runs before every tool that is not marked readOnly. Add stricter rules with combine(...).
  policy: sharedPolicy,
  // TODO: tune after reading a few traces. Small budgets surface problems early.
  budgets: { maxSteps: 20, maxVerifyRetries: 2 },
  evalsFile: here("./evals/cases.json"),
};

export default domain;
