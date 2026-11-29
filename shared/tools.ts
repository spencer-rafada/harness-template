/**
 * Tools shared by every domain in this product.
 * Typical: data access (read-only), a data-dictionary tool, search over product docs.
 *
 * Tips:
 * - Data access should be read-only by default. Give write tools only to domains that need them.
 * - A "describe" tool (tables, columns, terms) makes on-the-fly queries much more reliable.
 */
import { z } from "zod";
import { defineTool, type Tool } from "../src/index.js";

export const describeProduct = defineTool({
  name: "describe_product_data",
  description: "TODO: list the data this product exposes (tables, columns, domain terms). Call it before querying.",
  input: z.object({}),
  readOnly: true,
  async run() {
    return JSON.stringify({ note: "Replace with your data dictionary." });
  },
});

export const productTools: Tool[] = [describeProduct];
