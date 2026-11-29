/**
 * Usage:
 *   npm run agent    -- --domain example-stats "What is the Falcons' win rate?"
 *   npm run agent    -- --domain example-stats --resume <runId>
 *   npm run agent    -- --domain example-stats --runtime claude-agent-sdk "..."   (native | claude-agent-sdk | openai-agents)
 *   npm run eval     -- --domain example-stats [--filter basic] [--repeat 3] [--without sensor:grounded_numbers]
 *   npm run analyze  -- [--domain example-stats] [--last 50]
 *   npm run improve  -- --domain example-stats [--last 50]
 *   npm run lint:harness
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DomainConfig } from "./core/types.js";
import { runEvals } from "./evals/runner.js";
import { analyze, loadTraces, printAnalysis } from "./observe/analyze.js";
import { proposeImprovements } from "./observe/improve.js";
import { lintDomain, listDomains } from "./lint/harness-lint.js";
import { cliApprover } from "./verify/approvals.js";
import { judgeFromEnv, planFromEnv, pricingFromEnv, providerFromEnv } from "./providers/index.js";
import { createRuntime } from "./runtimes/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");

async function loadDomain(name: string): Promise<DomainConfig> {
  const file = resolve("domains", name, "domain.ts");
  if (!existsSync(file)) throw new Error(`No domain at domains/${name}/domain.ts`);
  const mod = await import(pathToFileURL(file).href);
  return (mod.domain ?? mod.default) as DomainConfig;
}

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const flags: Record<string, string | boolean | string[]> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      const value: string | boolean = next && !next.startsWith("--") ? (i++, next) : true;
      if (key === "without") flags.without = [...((flags.without as string[]) ?? []), String(value)];
      else flags[key] = value;
    } else positional.push(a);
  }
  return { command, flags, positional };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));

  if (command === "lint") {
    let errors = 0;
    for (const name of listDomains()) {
      const issues = lintDomain(await loadDomain(name), { isTemplate: name === "_template" });
      for (const i of issues) {
        if (i.level === "error") errors++;
        console.log(`${i.level === "error" ? "ERROR" : "warn "}  ${name}: ${i.message}`);
      }
      if (!issues.length) console.log(`ok     ${name}`);
    }
    process.exitCode = errors ? 1 : 0;
    return;
  }

  if (command === "analyze") {
    const domainName = str(flags.domain);
    const traces = loadTraces(".runs", { domain: domainName, last: Number(flags.last) || undefined });
    const domain = domainName ? await loadDomain(domainName) : undefined;
    printAnalysis(analyze(traces), domain?.sensors.map((s) => s.name));
    return;
  }

  const domain = await loadDomain(str(flags.domain) ?? "example-stats");

  if (command === "improve") {
    const traces = loadTraces(".runs", { domain: domain.name, last: Number(flags.last) || undefined });
    const file = await proposeImprovements({ provider: planFromEnv() ?? providerFromEnv(), domain, analysis: analyze(traces) });
    console.log(`Proposals written to ${file}\nReview them, apply what makes sense, then rerun: npm run eval -- --domain ${domain.name}`);
    return;
  }

  if (command === "run") {
    const task = positional.join(" ");
    const resume = str(flags.resume);
    if (!task && !resume) throw new Error('Give a task: npm run agent -- --domain example-stats "your question"');
    const runtime = await createRuntime(str(flags.runtime) ?? (process.env.HARNESS_RUNTIME || "native"));
    const result = await runtime.run({
      domain,
      task: task || undefined,
      resume,
      pricing: pricingFromEnv(),
      approver: cliApprover(),
      echo: !flags.quiet,
    });
    console.log(`\n${result.answer}\n`);
    console.log(
      `status=${result.status} steps=${result.steps} in=${result.usage.inputTokens} out=${result.usage.outputTokens} cache=${(result.cacheHitRate * 100).toFixed(0)}%` +
        (result.costUsd !== undefined ? ` cost=$${result.costUsd.toFixed(4)}` : "") +
        `\ntrace: ${result.traceFile}\nresume: npm run agent -- --domain ${domain.name} --resume ${result.runId}`,
    );
    if (result.reason) console.log(`reason: ${result.reason}`);
    process.exitCode = result.status === "completed" ? 0 : 1;
    return;
  }

  if (command === "eval") {
    const runtime = await createRuntime(str(flags.runtime) ?? (process.env.HARNESS_RUNTIME || "native"));
    const report = await runEvals({
      domain,
      runtime,
      judge: judgeFromEnv(),
      pricing: pricingFromEnv(),
      filter: str(flags.filter),
      repeat: Number(flags.repeat) || 1,
      without: (flags.without as string[]) ?? [],
    });
    process.exitCode = report.passRate === 1 ? 0 : 1;
    return;
  }

  console.log("Commands: run, eval, analyze, improve, lint. See README.md.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
