/**
 * Module: verification — sensors for this domain only (shared ones come from shared/).
 * Order of preference:
 *   1. Computational sensors (code decides): fast, cheap, repeatable.
 *   2. Inferential sensors (a model decides): only where code can't judge.
 * Write feedback for the model: what failed and how to fix it.
 */
import { groundedNumbers, type Sensor } from "../../src/index.js";
// import { llmJudge, judgeFromEnv, requirePattern } from "../../src/index.js";

export const sensors: Sensor[] = [
  groundedNumbers(), // remove if your answers don't contain data
  // TODO: add a domain check, e.g. requirePattern("cites_source", /source:/i, "Cite the source.")
  // llmJudge({ judge: judgeFromEnv(), rubric: "TODO: what a good answer must do" }),
];
