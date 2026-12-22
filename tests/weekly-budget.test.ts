import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MockProvider, defineTool, loadTraces, nativeRuntime, type AgentConfig, type AgentRuntime } from "../src/index.js";
import { weekOf } from "../src/state/weekly-budget.js";
import { RunManager, type RunManagerOptions } from "../surfaces/core/run-manager.js";
import { questionsPerWeekCap } from "../surfaces/core/setup.js";
import { createHttpApp } from "../surfaces/http/app.js";

const tmp = () => mkdtempSync(join(tmpdir(), "harness-week-"));

const look = defineTool({
  name: "look",
  description: "Looks at one more round of the demo.",
  input: z.object({}),
  readOnly: true,
  async run() {
    return "a round";
  },
});

const scout: AgentConfig = { name: "scout", instructions: "Answer.", tools: [look], sensors: [] };
const agents: Record<string, AgentConfig> = {
  scout,
  unsure: { ...scout, name: "unsure", hooks: { onFinish: () => ({ counts: false }) } },
  broken: {
    ...scout,
    name: "broken",
    hooks: {
      onFinish: () => {
        throw new Error("hook broke");
      },
    },
  },
  strict: {
    ...scout,
    name: "strict",
    budgets: { maxVerifyRetries: 0 },
    sensors: [{ name: "never", kind: "computational", check: async () => ({ pass: false, feedback: "no" }) }],
  },
};

const NY = "America/New_York";
const team = (over: Partial<{ key: string; cap: number; timeZone: string }> = {}) => ({ key: "team-1", cap: 2, timeZone: NY, ...over });
// Monday 2026-12-21 00:00 in New York is 05:00 UTC.
const SUNDAY = new Date("2026-12-21T04:59:59Z");
const MONDAY = new Date("2026-12-21T05:00:00Z");

/** The mock model reacts to the task text. A task with "slow" waits for release(). */
function setup(extra: Partial<RunManagerOptions> = {}) {
  const provider = new MockProvider((req) => {
    const task = JSON.stringify(req.messages[0]);
    if (task.includes("fail")) throw new Error("model down");
    if (task.includes("blank")) return { text: "  " };
    if (task.includes("explore")) return { toolCalls: [{ name: "look", input: {} }] };
    return { text: "Answer." };
  });
  const native = nativeRuntime(provider);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runtime: AgentRuntime = {
    id: "test",
    async run(o) {
      if (o.task?.includes("slow")) await gate;
      return native.run(o);
    },
  };
  const clock = { now: new Date("2026-12-23T12:00:00Z") };
  const runsDir = tmp();
  const manager = new RunManager({ agents, runtimeFor: () => runtime, runsDir, now: () => clock.now, ...extra });
  const app = createHttpApp(manager, { apiKeys: [], allowNoAuth: true });
  const post = async (body: Record<string, unknown>) => {
    const res = await app.request("/v1/runs", { method: "POST", body: JSON.stringify({ agent: "scout", task: "answer", wait: true, ...body }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const read = async (budget: Record<string, unknown>) => {
    const res = await app.request(`/v1/weekly-budget?${new URLSearchParams(Object.entries(budget).map(([k, v]) => [k, String(v)]))}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { provider, manager, runsDir, clock, release, app, post, read };
}

describe("weekly budget: refusals", () => {
  it("refuses a run over the server's cap before any model call, whatever cap the request asks for", async () => {
    const t = setup({ maxQuestionsPerWeek: 2 });
    const weeklyBudget = team({ cap: 50 });
    expect((await t.post({ weeklyBudget })).body.result.weeklyBudget).toEqual({ used: 1, left: 1, cap: 2, week: "2026-12-21" });
    expect((await t.post({ weeklyBudget })).status).toBe(200);
    const folders = readdirSync(t.runsDir);

    const refused = await t.post({ weeklyBudget });
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({
      error: "The weekly cap of 2 is used up. It resets Monday at 00:00 (America/New_York).",
      code: "weekly_budget_used_up",
      weeklyBudget: { used: 2, left: 0, cap: 2, week: "2026-12-21" },
    });
    expect(t.provider.requests).toHaveLength(2);
    expect(readdirSync(t.runsDir)).toEqual(folders);
  });

  it("applies a request's cap below the server's, and any cap when the server has none", async () => {
    for (const extra of [{ maxQuestionsPerWeek: 5 }, {}]) {
      const t = setup(extra);
      expect((await t.post({ weeklyBudget: team({ cap: 1 }) })).status).toBe(200);
      expect((await t.post({ weeklyBudget: team({ cap: 1 }) })).body.code).toBe("weekly_budget_used_up");
      expect((await t.post({ weeklyBudget: team({ cap: 1, key: "team-2" }) })).status).toBe(200);
    }
  });

  it("holds a place while a question runs, so two at once can't both take the last one", async () => {
    const t = setup();
    const weeklyBudget = team({ cap: 1 });
    const both = await Promise.all([t.post({ task: "slow", wait: false, weeklyBudget }), t.post({ task: "slow", wait: false, weeklyBudget })]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 429]);
    const refused = both.find((r) => r.status === 429)!;
    expect(refused.body.code).toBe("weekly_budget_in_progress");
    expect(refused.body.weeklyBudget).toMatchObject({ used: 0, left: 1, cap: 1 });

    const { runId } = both.find((r) => r.status === 202)!.body;
    const finished = new Promise<void>((resolve) => t.manager.subscribe(runId, (e) => void (e.type === "run_finished" && resolve())));
    t.release();
    await finished;
    expect((await t.read(weeklyBudget)).body.used).toBe(1);
    expect((await t.post({ weeklyBudget })).body.code).toBe("weekly_budget_used_up");
  });

  it("refuses when a cap is not a number, instead of dropping the cap", async () => {
    const t = setup({ maxQuestionsPerWeek: NaN });
    expect((await t.post({ weeklyBudget: team() })).status).toBe(429);
    expect(t.provider.requests).toHaveLength(0);
  });

  it("leaves the older 429s without a code", async () => {
    const t = setup();
    const app = createHttpApp(t.manager, { apiKeys: [], allowNoAuth: true, maxConcurrentRunsPerKey: 0 });
    const res = await app.request("/v1/runs", { method: "POST", body: JSON.stringify({ agent: "scout", task: "answer", weeklyBudget: team() }) });
    expect(res.status).toBe(429);
    expect(Object.keys(await res.json())).toEqual(["error"]);
  });
});

describe("weekly budget: what counts", () => {
  it.each([
    ["a model error", { task: "fail" }, "error"],
    ["a per-run budget", { task: "explore", budgets: { maxSteps: 1 } }, "budget_exceeded"],
    ["failed verification", { agent: "strict" }, "failed_verification"],
    ["onFinish says it doesn't count", { agent: "unsure" }, "completed"],
    ["onFinish throws", { agent: "broken" }, "error"],
    ["a blank answer", { task: "blank" }, "completed"],
  ])("does not count %s, and gives the place back", async (_name, body, status) => {
    const t = setup();
    const weeklyBudget = team({ cap: 1 });
    const r = await t.post({ ...body, weeklyBudget });
    expect(r.body.status).toBe(status);
    expect(r.body.result.weeklyBudget).toEqual({ used: 0, left: 1, cap: 1, week: "2026-12-21" });
    const next = await t.post({ weeklyBudget });
    expect(next.status).toBe(200);
    expect(next.body.result.weeklyBudget.used).toBe(1);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("engine down"))],
    [
      "throws before returning a promise",
      () => {
        throw new Error("engine down");
      },
    ],
  ])("gives the place back when a runtime %s", async (_name, run) => {
    const t = setup({ runtimeFor: () => ({ id: "bad", run }) });
    for (let i = 0; i < 2; i++) {
      const r = await t.post({ weeklyBudget: team({ cap: 1 }) });
      expect(r.status).toBe(200);
      expect(r.body.result).toMatchObject({ status: "error", reason: "engine down", weeklyBudget: { used: 0, left: 1 } });
    }
  });
});

describe("weekly budget: the week", () => {
  it.each([
    ["one second before Monday, New York", "2026-12-21T04:59:59Z", NY, "2026-12-14"],
    ["Monday 00:00, New York", "2026-12-21T05:00:00Z", NY, "2026-12-21"],
    ["one second before Monday, Tokyo", "2026-12-20T14:59:59Z", "Asia/Tokyo", "2026-12-14"],
    ["Monday 00:00, Tokyo", "2026-12-20T15:00:00Z", "Asia/Tokyo", "2026-12-21"],
    ["Sunday after the March clock change", "2026-03-09T03:59:59Z", NY, "2026-03-02"],
    ["Monday after the March clock change", "2026-03-09T04:00:00Z", NY, "2026-03-09"],
    ["a week that crosses a year", "2027-01-01T12:00:00Z", NY, "2026-12-28"],
  ])("%s", (_name, at, zone, week) => {
    expect(weekOf(new Date(at), zone)).toBe(week);
  });

  it("resets the count at Monday 00:00 in the zone passed", async () => {
    const t = setup();
    const weeklyBudget = team({ cap: 1 });
    t.clock.now = SUNDAY;
    expect((await t.post({ weeklyBudget })).status).toBe(200);
    expect((await t.post({ weeklyBudget })).status).toBe(429);
    t.clock.now = MONDAY;
    expect((await t.read(weeklyBudget)).body).toEqual({ used: 0, left: 1, cap: 1, week: "2026-12-21" });
    expect((await t.post({ weeklyBudget })).body.result.weeklyBudget).toEqual({ used: 1, left: 0, cap: 1, week: "2026-12-21" });
  });

  it("counts a run in the week it was admitted, even when it finishes after Monday", async () => {
    const t = setup();
    const weeklyBudget = team({ cap: 1 });
    t.clock.now = SUNDAY;
    const { runId, done } = await t.manager.start({ agent: "scout", task: "slow", weeklyBudget });
    t.clock.now = MONDAY;
    t.release();
    await done;
    expect(t.manager.get(runId)!.weeklyBudget).toEqual({ used: 1, left: 0, cap: 1, week: "2026-12-14" });
    expect((await t.read(weeklyBudget)).body).toMatchObject({ used: 0, week: "2026-12-21" });
  });
});

describe("weekly budget: storage", () => {
  it("survives a restart on the same runs folder", async () => {
    const t = setup();
    await t.post({ weeklyBudget: team() });
    const restarted = setup({ runsDir: t.runsDir });
    expect((await restarted.read(team())).body).toMatchObject({ used: 1, left: 1 });
  });

  it("never uses the key as a path", async () => {
    const t = setup();
    await t.post({ weeklyBudget: team({ key: "../../escape" }) });
    const files = readdirSync(join(t.runsDir, "budgets"));
    expect(files).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.json$/)]);
    expect((await t.read(team({ key: "../../escape" }))).body.used).toBe(1);
  });

  it("refuses the question when the count can't be read, instead of starting from 0", async () => {
    const t = setup();
    await t.post({ weeklyBudget: team() });
    const [file] = readdirSync(join(t.runsDir, "budgets"));
    for (const content of ["", "{", '{"2026-12-21":-5}']) {
      writeFileSync(join(t.runsDir, "budgets", file!), content);
      const r = await t.post({ weeklyBudget: team() });
      expect(r.status).toBe(503);
      const read = await t.read(team());
      expect(read.status).toBe(503);
      for (const { body } of [r, read]) {
        expect(body.error).toContain(`budgets/${file}`);
        expect(JSON.stringify(body)).not.toContain(t.runsDir);
      }
    }
    expect(t.provider.requests).toHaveLength(1);
  });

  it("finishes the run when the count can't be saved, and keeps the place held", async () => {
    const t = setup();
    const weeklyBudget = team({ cap: 1 });
    const { runId, done } = await t.manager.start({ agent: "scout", task: "slow", weeklyBudget });
    const events: any[] = [];
    t.manager.subscribe(runId, (e) => events.push(e));
    writeFileSync(join(t.runsDir, "budgets"), "a file where the folder should be");
    t.release();
    expect((await done).answer).toBe("Answer.");
    expect(t.manager.get(runId)!.status).toBe("completed");
    expect(t.manager.get(runId)!.weeklyBudget).toBeUndefined();
    expect(events.find((e) => e.type === "error")?.message).toContain("weekly count");
    expect(events.at(-1).type).toBe("run_finished");
    rmSync(join(t.runsDir, "budgets"));
    expect((await t.post({ weeklyBudget })).body.code).toBe("weekly_budget_in_progress");
  });

  it("keeps the file-system error and its path out of the events, and puts them on stderr", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = setup();
      const { runId, done } = await t.manager.start({ agent: "scout", task: "slow", user: "anonymous", weeklyBudget: team() });
      // A folder where the temporary file goes: reading the count works, saving it fails.
      const budgets = join(t.runsDir, "budgets");
      mkdirSync(join(budgets, `${createHash("sha256").update("team-1").digest("hex")}.json.tmp`), { recursive: true });
      t.release();
      await done;
      const events = await (await t.app.request(`/v1/runs/${runId}/events`)).text();
      expect(events).toContain("Could not update the weekly count");
      expect(events).not.toContain(t.runsDir);
      expect(events).not.toContain("EISDIR");
      expect(stderr).toHaveBeenCalledTimes(1);
      const [message, raw] = stderr.mock.calls[0]!;
      expect(message).toContain(runId);
      expect((raw as Error).message).toContain(budgets);
    } finally {
      stderr.mockRestore();
    }
  });

  it("is not read as a run by analyze", () => {
    const dir = tmp();
    for (const name of ["budgets", "run-1"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "trace.jsonl"), '{"type":"run_start","agent":"scout"}\n');
    }
    expect(loadTraces(dir).map((r) => r.runId)).toEqual(["run-1"]);
  });
});

describe("weekly budget: HTTP", () => {
  it("returns the same counts from the run, its status and the read endpoint", async () => {
    const t = setup({ maxQuestionsPerWeek: 3 });
    const weeklyBudget = team({ cap: 20 });
    const run = await t.post({ weeklyBudget });
    const counts = { used: 1, left: 2, cap: 3, week: "2026-12-21" };
    expect(run.body.result.weeklyBudget).toEqual(counts);
    const status = (await (await t.app.request(`/v1/runs/${run.body.runId}`)).json()) as any;
    expect(status.result.weeklyBudget).toEqual(counts);
    expect((await t.read(weeklyBudget)).body).toEqual(counts);
  });

  it("reads a team that never asked as unused, and writes nothing", async () => {
    const t = setup();
    expect(await t.read(team())).toEqual({ status: 200, body: { used: 0, left: 2, cap: 2, week: "2026-12-21" } });
    expect(existsSync(join(t.runsDir, "budgets"))).toBe(false);
  });

  it("does not count or change a run without a weekly budget", async () => {
    const t = setup({ maxQuestionsPerWeek: 0 });
    const r = await t.post({});
    expect(r.status).toBe(200);
    expect(r.body.result).not.toHaveProperty("weeklyBudget");
    expect(existsSync(join(t.runsDir, "budgets"))).toBe(false);
  });

  it.each([
    ["a bad time zone", { timeZone: "Mars/Base" }, "America/New_York"],
    ["an empty key", { key: "" }, "key"],
    ["a negative cap", { cap: -1 }, "cap"],
    ["a cap that isn't whole", { cap: 1.5 }, "cap"],
  ])("answers 400 to %s, on both endpoints", async (_name, over, hint) => {
    const t = setup();
    for (const r of [await t.post({ weeklyBudget: team(over) }), await t.read(team(over))]) {
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body.issues)).toContain(hint);
    }
    expect(t.provider.requests).toHaveLength(0);
  });

  it("needs all three values to read a count", async () => {
    const t = setup();
    for (const missing of ["key", "cap", "timeZone"]) {
      const { [missing as "key"]: _, ...rest } = team();
      expect((await t.read(rest)).status).toBe(400);
    }
  });

  it.each(["", " ", "\t", " 2", "0x10", "1e2", "+2", "abc"])("answers 400 to the query cap %j, which isn't only digits", async (cap) => {
    const r = await setup().read({ ...team(), cap });
    expect(r.status).toBe(400);
    expect(r.body.issues).toEqual([expect.objectContaining({ path: ["cap"], message: "cap must be a whole number, 0 or more" })]);
  });

  it("reads a query cap of 0", async () => {
    expect((await setup().read(team({ cap: 0 }))).body).toMatchObject({ used: 0, left: 0, cap: 0 });
  });
});

describe("HARNESS_MAX_QUESTIONS_PER_WEEK", () => {
  it("is off when blank, and stops startup when it isn't a whole number", () => {
    expect(questionsPerWeekCap(undefined)).toBeUndefined();
    expect(questionsPerWeekCap("")).toBeUndefined();
    expect(questionsPerWeekCap(" 20 ")).toBe(20);
    expect(questionsPerWeekCap("0")).toBe(0);
    for (const bad of ["abc", "-1", "2.5", "20/week"]) expect(() => questionsPerWeekCap(bad)).toThrow(/HARNESS_MAX_QUESTIONS_PER_WEEK must be/);
  });
});
