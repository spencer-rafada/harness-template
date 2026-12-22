import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { capBudgets } from "../surfaces/core/run-manager.js";
import { createManagerFromEnv, httpLimitsFromEnv, questionsPerWeekCap, runCapsFromEnv } from "../surfaces/core/setup.js";

const COST = "HARNESS_MAX_COST_PER_RUN_USD";
const STEPS = "HARNESS_MAX_STEPS_PER_RUN";
const CONCURRENT = "HARNESS_MAX_CONCURRENT_RUNS";
const REQUESTS = "HARNESS_MAX_REQUESTS_PER_MINUTE";

const settings = [
  { name: COST, read: (v?: string) => runCapsFromEnv({ [COST]: v }).maxCostUsd, unset: undefined },
  { name: STEPS, read: (v?: string) => runCapsFromEnv({ [STEPS]: v }).maxSteps, unset: undefined },
  { name: CONCURRENT, read: (v?: string) => httpLimitsFromEnv({ [CONCURRENT]: v }).maxConcurrentRunsPerKey, unset: 3 },
  { name: REQUESTS, read: (v?: string) => httpLimitsFromEnv({ [REQUESTS]: v }).maxRequestsPerMinutePerKey, unset: 60 },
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
    const blank = { [COST]: "", [STEPS]: "  " };
    expect(runCapsFromEnv({})).toStrictEqual({});
    expect(runCapsFromEnv(blank)).toStrictEqual({});
    expect(capBudgets({ maxSteps: 5, maxCostUsd: 1 }, runCapsFromEnv(blank))).toStrictEqual({ maxSteps: 5, maxCostUsd: 1 });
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
    for (const [k, v] of Object.entries({ [COST]: "", [STEPS]: "", HARNESS_MAX_QUESTIONS_PER_WEEK: "", ...env })) vi.stubEnv(k, v);
  };

  it.each([COST, STEPS])("rejects when %s isn't a valid number", async (name) => {
    stub({ [name]: "three" });
    await expect(createManagerFromEnv()).rejects.toThrow(`${name} must be`);
  });

  it("gives the caps to the run manager", async () => {
    stub({ [COST]: "0.5", [STEPS]: "10" });
    expect((await createManagerFromEnv())["opts"].caps).toStrictEqual({ maxCostUsd: 0.5, maxSteps: 10 });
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
});

async function freePort(): Promise<number> {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}
