/**
 * Product-level code shared by every domain in this product.
 *
 *   src/      core harness — comes from harness-template; change it there, then merge
 *   shared/   this product's shared tools, sensors, policy, data access   <- you are here
 *   domains/  one folder per agent job in this product
 *
 * Put something here when two or more domains need it (a database client, a data
 * dictionary tool, a "never invent numbers" sensor). Keep domain-only code in the domain.
 */
import { answerLength, combine, denyPatterns, DESTRUCTIVE, type Policy, type Sensor, type Tool } from "../src/index.js";
import { productTools } from "./tools.js";

export const product = {
  /** TODO: your product name, e.g. "prefire". Used in docs and traces. */
  name: "__PRODUCT_NAME__",
};

/** Tools every domain gets. Domains add their own on top. */
export const sharedTools: Tool[] = [...productTools];

/** Sensors every domain gets. Domains add their own on top. */
export const sharedSensors: Sensor[] = [answerLength({ max: 4_000 })];

/** Product-wide permission policy. Domains can combine it with stricter rules. */
export const sharedPolicy: Policy = combine(denyPatterns(DESTRUCTIVE));

/** Product-wide rules, added before each domain's own instructions. Keep it short. */
export const sharedInstructions = `TODO: 2–5 lines every agent in this product must follow.`;
