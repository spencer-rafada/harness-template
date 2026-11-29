/**
 * Example domain: a tiny "on-the-fly analysis" agent.
 * It shows every module wired up. Copy domains/_template to start your own.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  answerLength,
  groundedNumbers,
  requirePattern,
  type DomainConfig,
} from "../../src/index.js";
import { tools } from "./tools.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export const domain: DomainConfig = {
  name: "example-stats",
  instructions: readFileSync(here("./instructions.md"), "utf8"),
  tools,
  // Computational sensors only. Add llmJudge(...) where code can't judge.
  sensors: [
    answerLength({ max: 1_500 }),
    groundedNumbers(),
    requirePattern(
      "sample_size",
      /\bn\s*=\s*\d+|\b\d+\s+(matches|maps|games)\b|no (data|matches)/i,
      'State the sample size, e.g. "(n=8 matches)", or say there is no data.',
    ),
  ],
  skillsDir: here("./skills"),
  // All tools are read-only, so no policy is needed. See domains/_template for one.
  hooks: {
    // Startup context (LangChain's LocalContextMiddleware): facts the agent should not have to discover.
    onStart: () => "Dataset: 16 maps played by the Falcons and the Wolves. Rows are per map, from `team`'s view.",
  },
  budgets: { maxSteps: 12, maxVerifyRetries: 1 },
  evalsFile: here("./evals/cases.json"),
};

export default domain;
