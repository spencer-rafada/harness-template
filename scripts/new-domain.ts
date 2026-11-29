/**
 * Create a new domain from domains/_template.
 *   npm run new-domain -- my-domain
 */
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const name = process.argv[2];
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
  console.error("Usage: npm run new-domain -- my-domain   (lowercase letters, numbers, dashes)");
  process.exit(1);
}

const target = join("domains", name);
if (existsSync(target)) {
  console.error(`domains/${name} already exists`);
  process.exit(1);
}

cpSync(join("domains", "_template"), target, { recursive: true });
const domainFile = join(target, "domain.ts");
writeFileSync(domainFile, readFileSync(domainFile, "utf8").replace("__DOMAIN_NAME__", name));

console.log(`Created domains/${name}

Next steps (docs/new-domain-checklist.md):
  1. Write 5–20 real tasks in domains/${name}/evals/cases.json
  2. Build the tools in domains/${name}/tools.ts
  3. Write short instructions in domains/${name}/instructions.md
  4. Add sensors in domains/${name}/sensors.ts
  5. Run: npm run eval -- --domain ${name}`);
