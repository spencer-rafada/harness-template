/**
 * Usage:
 *   npm run task    -- --agent example-stats "What is the Falcons' win rate?"
 *   npm run task    -- --agent example-stats --resume <runId>
 *   npm run task    -- --agent example-stats --runtime claude-agent-sdk "..."   (native | claude-agent-sdk | openai-agents)
 *   npm run eval     -- --agent example-stats [--filter basic] [--repeat 3] [--without sensor:grounded_numbers]
 *   npm run analyze  -- [--agent example-stats] [--last 50]
 *   npm run improve  -- --agent example-stats [--last 50]
 *   npm run eval     -- --agent all --filter smoke --fail-under 1      (CI gate)
 *   npm run eval     -- --agent example-stats --model <new-model-id>  (try a new model)
 *   npm run compare  -- --agent example-stats                         (latest report per model/runtime)
 *   npm run lint:harness
 */
import { existsSync } from "node:fs";
import { loadAgent, loadAllAgents } from "./core/agents.js";
import { compareReports, printComparison } from "./evals/compare.js";
import { runEvals } from "./evals/runner.js";
import { analyze, loadTraces, printAnalysis } from "./observe/analyze.js";
import { proposeImprovements } from "./observe/improve.js";
import { lintAgent, listAgents } from "./lint/harness-lint.js";
import { cliApprover } from "./verify/approvals.js";
import { judgeFromEnv, planFromEnv, pricingFromEnv, providerFromEnv } from "./providers/index.js";
import { createRuntime } from "./runtimes/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");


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
    for (const name of listAgents()) {
      const issues = lintAgent(await loadAgent(name), { isTemplate: name === "_template" });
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
    const agentName = str(flags.agent);
    const traces = loadTraces(".runs", { agent: agentName, last: Number(flags.last) || undefined });
    const agent = agentName ? await loadAgent(agentName) : undefined;
    printAnalysis(analyze(traces), agent?.sensors.map((s) => s.name));
    return;
  }

  // --model overrides HARNESS_MODEL for this command (try a new model without editing .env).
  if (str(flags.model)) process.env.HARNESS_MODEL = str(flags.model);

  if (command === "compare") {
    const name = str(flags.agent) ?? "example-stats";
    printComparison(name, compareReports(name));
    return;
  }

  if (command === "eval") {
    const runtime = await createRuntime(str(flags.runtime) ?? (process.env.HARNESS_RUNTIME || "native"));
    const which = str(flags.agent) ?? "example-stats";
    const agents = which === "all" ? Object.values(await loadAllAgents()) : [await loadAgent(which)];
    const failUnder = flags["fail-under"] !== undefined ? Number(flags["fail-under"]) : 1;
    let failed = false;
    for (const agent of agents) {
      if (agents.length > 1) console.log(`
=== ${agent.name} ===`);
      const report = await runEvals({
        agent,
        runtime,
        judge: judgeFromEnv(),
        pricing: pricingFromEnv(),
        filter: str(flags.filter),
        repeat: Number(flags.repeat) || 1,
        without: (flags.without as string[]) ?? [],
      });
      if (report.cases.length && report.passRate < failUnder) failed = true;
    }
    process.exitCode = failed ? 1 : 0;
    return;
  }

  if (command === "improve") {
    const which = str(flags.agent) ?? "example-stats";
    const agents = which === "all" ? Object.values(await loadAllAgents()) : [await loadAgent(which)];
    for (const agent of agents) {
      const traces = loadTraces(".runs", { agent: agent.name, last: Number(flags.last) || undefined });
      if (!traces.length) {
        console.log(`No traces for ${agent.name} yet. Run evals or real tasks first.`);
        continue;
      }
      const file = await proposeImprovements({ provider: planFromEnv() ?? providerFromEnv(), agent, analysis: analyze(traces) });
      console.log(`Proposals for ${agent.name}: ${file}`);
    }
    console.log("Review the proposals, apply what makes sense, then rerun evals.");
    return;
  }

  const agent = await loadAgent(str(flags.agent) ?? "example-stats");


  if (command === "run") {
    const task = positional.join(" ");
    const resume = str(flags.resume);
    if (!task && !resume) throw new Error('Give a task: npm run task -- --agent example-stats "your question"');
    const runtime = await createRuntime(str(flags.runtime) ?? (process.env.HARNESS_RUNTIME || "native"));
    const result = await runtime.run({
      agent,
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
        `\ntrace: ${result.traceFile}\nresume: npm run task -- --agent ${agent.name} --resume ${result.runId}`,
    );
    if (result.reason) console.log(`reason: ${result.reason}`);
    process.exitCode = result.status === "completed" ? 0 : 1;
    return;
  }

  console.log("Commands: run, eval, compare, analyze, improve, lint. See README.md.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
