/**
 * Usage:
 *   npm run agent -- --domain example-stats "What is the Falcons' win rate?"
 *   npm run eval  -- --domain example-stats [--filter basic]
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DomainConfig } from "./core/types.js";
import { runAgent } from "./core/loop.js";
import { runEvals } from "./evals/runner.js";
import { judgeFromEnv, pricingFromEnv, providerFromEnv } from "./providers/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");

async function loadDomain(name: string): Promise<DomainConfig> {
  const file = resolve("domains", name, "domain.ts");
  if (!existsSync(file)) throw new Error(`No domain at domains/${name}/domain.ts`);
  const mod = await import(pathToFileURL(file).href);
  return (mod.domain ?? mod.default) as DomainConfig;
}

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else flags[a.slice(2)] = true;
    } else positional.push(a);
  }
  return { command, flags, positional };
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  const domainName = String(flags.domain ?? "example-stats");
  const domain = await loadDomain(domainName);

  if (command === "run") {
    const task = positional.join(" ");
    if (!task) throw new Error('Give a task: npm run agent -- --domain example-stats "your question"');
    const result = await runAgent({
      provider: providerFromEnv(),
      domain,
      task,
      pricing: pricingFromEnv(),
      echo: !flags.quiet,
    });
    console.log(`\n${result.answer}\n`);
    console.log(
      `status=${result.status} steps=${result.steps} in=${result.usage.inputTokens} out=${result.usage.outputTokens}` +
        (result.costUsd !== undefined ? ` cost=$${result.costUsd.toFixed(4)}` : "") +
        `\ntrace: ${result.traceFile}`,
    );
    if (result.reason) console.log(`reason: ${result.reason}`);
    process.exitCode = result.status === "completed" ? 0 : 1;
    return;
  }

  if (command === "eval") {
    const report = await runEvals({
      domain,
      provider: providerFromEnv(),
      judge: judgeFromEnv(),
      pricing: pricingFromEnv(),
      filter: typeof flags.filter === "string" ? flags.filter : undefined,
    });
    process.exitCode = report.passRate === 1 ? 0 : 1;
    return;
  }

  console.log("Commands: run, eval. See README.md.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
