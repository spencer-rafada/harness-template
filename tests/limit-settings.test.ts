import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pricingFromEnv } from "../src/index.js";
import { capBudgets } from "../surfaces/core/run-manager.js";
import { createManagerFromEnv, httpLimitsFromEnv, keepRunsDaysFromEnv, questionsPerWeekCap, runCapsFromEnv } from "../surfaces/core/setup.js";

const COST = "HARNESS_MAX_COST_PER_RUN_USD";
const STEPS = "HARNESS_MAX_STEPS_PER_RUN";
const SECONDS = "HARNESS_MAX_SECONDS_PER_RUN";
const CONCURRENT = "HARNESS_MAX_CONCURRENT_RUNS";
const REQUESTS = "HARNESS_MAX_REQUESTS_PER_MINUTE";
const KEEP_DAYS = "HARNESS_KEEP_RUNS_DAYS";
const RUNTIME = "HARNESS_RUNTIME";
const ALLOWED = "HARNESS_ALLOWED_RUNTIMES";
const PRICE_IN = "HARNESS_PRICE_INPUT_PER_MTOK";
const PRICE_OUT = "HARNESS_PRICE_OUTPUT_PER_MTOK";
// Blank, so a local .env can't change a result.
const noRuntimeOrPrices = { [RUNTIME]: "", [ALLOWED]: "", [PRICE_IN]: "", [PRICE_OUT]: "" };
// Made-up prices.
const prices = { [PRICE_IN]: "3", [PRICE_OUT]: "5" };

/** The cap is in ms. Unset stays undefined. */
const readSeconds = (v?: string) => {
  const ms = runCapsFromEnv({ [SECONDS]: v }).maxWallClockMs;
  return ms === undefined ? undefined : ms / 1000;
};

const settings = [
  { name: COST, read: (v?: string) => runCapsFromEnv({ [COST]: v }).maxCostUsd, unset: undefined },
  { name: STEPS, read: (v?: string) => runCapsFromEnv({ [STEPS]: v }).maxSteps, unset: undefined },
  { name: SECONDS, read: readSeconds, unset: undefined },
  { name: CONCURRENT, read: (v?: string) => httpLimitsFromEnv({ [CONCURRENT]: v }).maxConcurrentRunsPerKey, unset: 3 },
  { name: REQUESTS, read: (v?: string) => httpLimitsFromEnv({ [REQUESTS]: v }).maxRequestsPerMinutePerKey, unset: 60 },
  { name: KEEP_DAYS, read: (v?: string) => keepRunsDaysFromEnv({ [KEEP_DAYS]: v }), unset: undefined },
];
const wholeNumberSettings = settings.filter((s) => s.name !== COST);
const readCost = settings[0]!.read;

describe("limit settings", () => {
  describe.each(settings)("$name", ({ name, read, unset }) => {
    it.each(["three", "3x", "-1", "0", "Infinity", "1e400", "1,000"])("refuses %j and names the setting", (bad) => {
      expect(() => read(bad)).toThrow(`${name} must be`);
      expect(() => read(bad)).toThrow(`Got "${bad}".`);
    });

    it.each([undefined, "", "  "])("uses the default for %j", (blank) => {
      expect(read(blank)).toBe(unset);
    });
  });

  describe.each(wholeNumberSettings)("$name", ({ name, read }) => {
    it.each([["1", 1], ["25", 25], [" 4 ", 4], ["1e3", 1000], ["5.0", 5]])("accepts %j", (value, parsed) => {
      expect(read(value)).toBe(parsed);
    });

    it.each(["2.5", "0.5"])("refuses the decimal %j", (bad) => {
      expect(() => read(bad)).toThrow(`${name} must be a whole number of 1 or more`);
    });
  });

  it.each([["0.5", 0.5], [".5", 0.5], ["1e-2", 0.01], ["2", 2], [" 1.25 ", 1.25]])("accepts a cost of %j", (value, parsed) => {
    expect(readCost(value)).toBe(parsed);
  });

  it("leaves a request's own budgets as they are when no cap is set", () => {
    const blank = { [COST]: "", [STEPS]: "  ", [SECONDS]: "" };
    expect(runCapsFromEnv({})).toStrictEqual({});
    expect(runCapsFromEnv(blank)).toStrictEqual({});
    const request = { maxSteps: 5, maxCostUsd: 1, maxWallClockMs: 900_000 };
    expect(capBudgets(request, runCapsFromEnv(blank))).toStrictEqual(request);
  });

  it("words the weekly cap's error the same way", () => {
    expect(() => questionsPerWeekCap("abc")).toThrow(
      new Error('HARNESS_MAX_QUESTIONS_PER_WEEK must be a whole number, or blank for no cap. Got "abc".'),
    );
  });
});

describe("createManagerFromEnv", () => {
  afterEach(() => vi.unstubAllEnvs());

  const stub = (env: Record<string, string>) => {
    for (const [k, v] of Object.entries({ [COST]: "", [STEPS]: "", [SECONDS]: "", HARNESS_MAX_QUESTIONS_PER_WEEK: "", ...noRuntimeOrPrices, ...env })) vi.stubEnv(k, v);
  };

  it.each([COST, STEPS, SECONDS])("rejects when %s isn't a valid number", async (name) => {
    stub({ [name]: "three" });
    await expect(createManagerFromEnv()).rejects.toThrow(`${name} must be`);
  });

  it("gives the caps to the run manager", async () => {
    stub({ [COST]: "0.5", [STEPS]: "10", [SECONDS]: "90", ...prices });
    expect((await createManagerFromEnv())["opts"].caps).toStrictEqual({ maxCostUsd: 0.5, maxSteps: 10, maxWallClockMs: 90_000 });
  });

  it("gives the prices to the run manager", async () => {
    stub(prices);
    expect((await createManagerFromEnv())["opts"].pricing).toStrictEqual({ inputPerMTok: 3, outputPerMTok: 5 });
  });

  const badPrices = ["", "  ", "abc", "0", "-3", "Infinity"];

  it.each(badPrices)("counts a price of %j as not set", (bad) => {
    stub({ ...prices, [PRICE_IN]: bad });
    expect(pricingFromEnv()).toBeUndefined();
    stub({ ...prices, [PRICE_OUT]: bad });
    expect(pricingFromEnv()).toBeUndefined();
  });

  describe("with a cost cap", () => {
    it.each<[string, Record<string, string>, string[]]>([
      ["native without prices", {}, [PRICE_IN, PRICE_OUT]],
      ["native without an output price", { ...prices, [PRICE_OUT]: "" }, [PRICE_IN, PRICE_OUT]],
      ["native with a negative input price", { ...prices, [PRICE_IN]: "-3" }, [PRICE_IN, PRICE_OUT]],
      ["openai-agents, even with prices", { ...prices, [RUNTIME]: "openai-agents" }, ['"openai-agents" runtime', ALLOWED]],
      ["claude-agent-sdk next to native without prices", { [RUNTIME]: "claude-agent-sdk", [ALLOWED]: "claude-agent-sdk, native" }, [PRICE_IN, PRICE_OUT]],
      ["native with prices next to openai-agents", { ...prices, [ALLOWED]: "native,openai-agents" }, ['"openai-agents" runtime', ALLOWED]],
    ])("refuses %s", async (_, env, named) => {
      stub({ [COST]: "0.5", ...env });
      const error: Error = await createManagerFromEnv().then(
        () => expect.unreachable("startup should fail"),
        (e) => e,
      );
      for (const text of [COST, ...named]) expect(error.message).toContain(text);
    });

    // HARNESS_MODEL is blank, so creating a native runtime at startup would fail.
    it.each<[string, Record<string, string>]>([
      ["native with both prices", prices],
      ["claude-agent-sdk without prices", { [RUNTIME]: "claude-agent-sdk" }],
      ["native with prices next to claude-agent-sdk", { ...prices, [ALLOWED]: "native,claude-agent-sdk," }],
    ])("accepts %s", async (_, env) => {
      stub({ [COST]: "0.5", HARNESS_MODEL: "", ...env });
      expect((await createManagerFromEnv())["opts"].caps).toStrictEqual({ maxCostUsd: 0.5 });
    });
  });

  it.each(badPrices)("with no cost cap, starts every runtime with a price of %j", async (bad) => {
    stub({ [ALLOWED]: "native,claude-agent-sdk,openai-agents", [PRICE_IN]: bad, [PRICE_OUT]: bad });
    expect((await createManagerFromEnv())["opts"].pricing).toBeUndefined();
  });
});

// These start surfaces/http/server.ts as its own process, side by side to keep the file quick.
describe.concurrent("HTTP server startup", { timeout: 60_000 }, () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

  /** Resolves once the server listens or exits. `code` is null while it runs. */
  async function start(env: NodeJS.ProcessEnv, cwd = root) {
    const child: ChildProcess = spawn(process.execPath, ["--import", tsx, join(root, "surfaces/http/server.ts")], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HARNESS_API_KEYS: "",
        PORT: "0",
        ...Object.fromEntries(settings.map((s) => [s.name, ""])),
        ...noRuntimeOrPrices,
        ...env,
      },
    });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));
    const closed = once(child, "close");
    const listening = new Promise<void>((resolve) => {
      let out = "";
      child.stdout!.on("data", (d) => (out += d).includes("listening on") && resolve());
    });
    await Promise.race([closed, listening]);
    return {
      code: child.exitCode,
      stderr,
      /** Resolves once it has exited, with the exit code and everything it wrote to stderr. */
      exited: closed.then(() => ({ code: child.exitCode, stderr })),
      alive: () => child.exitCode === null,
      stop: async () => {
        child.kill("SIGKILL");
        await closed;
      },
    };
  }

  it.each(settings.map((s) => s.name))("exits with an error when %s isn't a valid number", async (name) => {
    const server = await start({ [name]: "three" });
    await server.stop();
    expect(server.code).toBe(1);
    expect(server.stderr).toContain(`${name} must be`);
  });

  it("exits with an error when a cost cap is set and native has no prices", async () => {
    const server = await start({ [COST]: "0.5" });
    await server.stop();
    expect(server.code).toBe(1);
    expect(server.stderr).toContain(`${COST} is set`);
    expect(server.stderr).toContain(`${PRICE_IN} and ${PRICE_OUT}`);
  });

  it("checks a value that comes from .env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-limits-"));
    try {
      writeFileSync(join(dir, ".env"), `${CONCURRENT}=three\n`);
      const server = await start({ [CONCURRENT]: undefined }, dir);
      await server.stop();
      expect(server.code).toBe(1);
      expect(server.stderr).toContain(`${CONCURRENT} must be`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["the limit that is set", "2", 2],
    ["60 when it is blank", "", 60],
  ])("answers 429 after %s", async (_, value, limit) => {
    const port = await freePort();
    const server = await start({ [REQUESTS]: value, PORT: String(port) });
    try {
      const statuses: number[] = [];
      for (let i = 0; i <= limit; i++) statuses.push((await fetch(`http://127.0.0.1:${port}/v1/agents`)).status);
      expect(statuses).toEqual([...Array(limit).fill(200), 429]);
    } finally {
      await server.stop();
    }
  });

  describe("deleting old run folders", () => {
    // The server uses .runs under its working directory, so these always run in a temp folder.
    function oldRun() {
      const dir = mkdtempSync(join(tmpdir(), "harness-keep-"));
      const run = join(dir, ".runs", "2026-01-02T03-04-05-a1b2c3");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "trace.jsonl"), "{}\n");
      const at = new Date(Date.now() - 31 * 86_400_000);
      utimesSync(join(run, "trace.jsonl"), at, at);
      return { dir, run };
    }

    /** Resolves once the server answers. Another process can take the free port first; then it tries another. */
    async function startAnswering(env: NodeJS.ProcessEnv, cwd: string) {
      for (;;) {
        const port = await freePort();
        const server = await start({ ...env, PORT: String(port) }, cwd);
        while (server.alive()) {
          const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
          if (ok && server.alive()) return server;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const { stderr } = await server.exited;
        if (!stderr.includes("EADDRINUSE")) throw new Error(`The server exited: ${stderr}`);
      }
    }

    it("deletes one at start when the setting is 30", async () => {
      const { dir, run } = oldRun();
      const server = await start({ [KEEP_DAYS]: "30" }, dir);
      try {
        await vi.waitFor(() => expect(existsSync(run)).toBe(false), 10_000);
      } finally {
        await server.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([["blank", ""], ["unset", undefined]])("keeps it when the setting is %s", async (_, value) => {
      const { dir, run } = oldRun();
      const server = await startAnswering({ [KEEP_DAYS]: value }, dir);
      try {
        // The first check would run when the port is bound, before the server can answer.
        expect(existsSync(run)).toBe(true);
      } finally {
        await server.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("deletes nothing when the port is already in use", async () => {
      const { dir, run } = oldRun();
      const other = createServer().listen(0);
      await once(other, "listening");
      try {
        const server = await start({ [KEEP_DAYS]: "30", PORT: String((other.address() as AddressInfo).port) }, dir);
        const { code, stderr } = await server.exited;
        expect(code).toBe(1);
        expect(stderr).toContain("EADDRINUSE");
        expect(existsSync(run)).toBe(true);
      } finally {
        other.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

async function freePort(): Promise<number> {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}
