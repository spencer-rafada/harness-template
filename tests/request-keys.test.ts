import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig, AgentRuntime, RunResult } from "../src/index.js";
import { RunManager, type RunManagerOptions } from "../surfaces/core/run-manager.js";
import { createHttpApp, type HttpOptions } from "../surfaces/http/app.js";
import { KEEP_ENDED_KEY_MS, MAX_ENDED_KEYS, RequestKeys } from "../surfaces/http/request-keys.js";

const helper: AgentConfig = { name: "helper", instructions: "Answer.", tools: [], sensors: [] };
const KEY = "0b0e7c1e-5a55-4f43-9d0b-2f1f4a3c9d10";
const week = { key: "team-1", cap: 20, timeZone: "UTC" };
const usedUp = { ...week, cap: 1 };

const answered = (runId: string): RunResult => ({
  runId,
  status: "completed",
  answer: "Done.",
  steps: 1,
  usage: { inputTokens: 0, outputTokens: 0 },
  cacheHitRate: 0,
  toolRecords: [],
  traceFile: "",
  durationMs: 0,
});

/** Runs end at once, or wait for `finish()` when `held`. */
function setup({ held = false, manager: m = {}, http = {} }: { held?: boolean; manager?: Partial<RunManagerOptions>; http?: Partial<HttpOptions> } = {}) {
  let finish = () => {};
  const gate = held ? new Promise<void>((resolve) => (finish = resolve)) : undefined;
  const run = vi.fn(async (o: { runId?: string }) => {
    await gate;
    return answered(o.runId!);
  });
  const runtime = { id: "fake", run } as AgentRuntime;
  const manager = new RunManager({ agents: { helper }, runtimeFor: () => runtime, runsDir: mkdtempSync(join(tmpdir(), "harness-keys-")), ...m });
  const app = createHttpApp(manager, { apiKeys: ["one", "two"], ...http });
  const headers = (caller: string) => ({ authorization: `Bearer ${caller}`, "content-type": "application/json" });
  const send = async (raw: string, caller = "one") => {
    const res = await app.request("/v1/runs", { method: "POST", headers: headers(caller), body: raw });
    return { status: res.status, body: (await res.json()) as any };
  };
  const post = (body: object = {}, caller?: string) => send(JSON.stringify({ agent: "helper", task: "x", requestKey: KEY, ...body }), caller);
  const used = async () => ((await (await app.request("/v1/weekly-budget?key=team-1&cap=20&timeZone=UTC", { headers: headers("one") })).json()) as any).used;
  return { app, manager, runtime, run, post, send, used, finish: () => finish() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /v1/runs with a requestKey", () => {
  it("sent again after the run ended: same run, counted once in the week", async () => {
    const t = setup();
    const first = await t.post({ weeklyBudget: week });
    await vi.waitFor(async () => expect(await t.used()).toBe(1));
    const second = await t.post({ weeklyBudget: week });
    expect([first.status, second.status]).toEqual([202, 202]);
    expect(second.body).toEqual({ ...first.body, status: "completed" });
    expect(t.run).toHaveBeenCalledTimes(1);
    expect(await t.used()).toBe(1);
  });

  it("without a key, the same start sent twice is two runs, as before", async () => {
    const t = setup();
    const first = await t.post({ requestKey: undefined, wait: true, weeklyBudget: week });
    const second = await t.post({ requestKey: undefined, wait: true, weeklyBudget: week });
    expect(second.body.runId).not.toBe(first.body.runId);
    expect(await t.used()).toBe(2);
  });

  it("five at the same moment, while the first is still starting: one run in one place", async () => {
    let ready = () => {};
    const starting = new Promise<void>((resolve) => (ready = resolve));
    const t = setup({ held: true, http: { maxConcurrentRunsPerKey: 2 }, manager: { runtimeFor: async () => (await starting, t.runtime) } });
    const all = Array.from({ length: 5 }, () => t.post());
    await new Promise((resolve) => setTimeout(resolve, 10));
    all.push(t.post()); // the others are waiting for the start by now
    ready();
    const answers = await Promise.all(all);
    expect(answers.map((a) => a.status)).toEqual([202, 202, 202, 202, 202, 202]);
    expect(new Set(answers.map((a) => a.body.runId)).size).toBe(1);
    expect(t.run).toHaveBeenCalledTimes(1);
    // One of the two places is still free, and only one.
    expect((await t.post({ requestKey: undefined })).status).toBe(202);
    expect((await t.post({ requestKey: undefined })).status).toBe(429);
  });

  it("a repeat needs no place: it gets the run even when every place is taken", async () => {
    const t = setup({ held: true, http: { maxConcurrentRunsPerKey: 1 } });
    const first = await t.post();
    expect((await t.post({ requestKey: undefined })).status).toBe(429);
    expect(await t.post()).toEqual(first);
  });

  it("gets the run that took the week's last place, while it runs and after", async () => {
    const t = setup({ held: true });
    const first = await t.post({ weeklyBudget: usedUp });
    expect(await t.post({ weeklyBudget: usedUp })).toEqual(first);
    t.finish();
    await vi.waitFor(async () => expect(await t.used()).toBe(1));
    const after = await t.post({ weeklyBudget: usedUp });
    expect(after).toMatchObject({ status: 202, body: { runId: first.body.runId } });
    expect((await t.post({ requestKey: undefined, weeklyBudget: usedUp })).body.code).toBe("weekly_budget_used_up");
  });

  it("with wait, both get the result of the one run", async () => {
    const t = setup({ held: true });
    const both = [t.post({ wait: true }), t.post({ wait: true })];
    await vi.waitFor(() => expect(t.run).toHaveBeenCalled());
    t.finish();
    const [first, second] = await Promise.all(both);
    expect(first).toMatchObject({ status: 200, body: { result: { answer: "Done." } } });
    expect(second).toEqual(first);
    expect(await t.post({ wait: true })).toEqual(first);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it("answers a run that ended in an error the same way: that run, not a new one", async () => {
    const t = setup();
    t.run.mockRejectedValue(new Error("model down"));
    const first = await t.post({ wait: true });
    expect(first.body.status).toBe("error");
    expect(await t.post({ wait: true })).toEqual(first);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another task", { task: "y" }],
    ["another limit", { budgets: { maxSteps: 3 } }],
    ["another weekly cap", { weeklyBudget: { ...week, cap: 5 } }],
    ["wait added", { wait: true }],
  ])("refuses the key with a different body (%s), starts nothing and keeps the first run", async (_, change) => {
    const t = setup({ held: true, http: { maxConcurrentRunsPerKey: 2 } });
    const first = await t.post();
    const other = await t.post(change);
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ error: expect.stringContaining("different body"), code: "request_key_reused" });
    expect(await t.post()).toEqual(first);
    expect(t.run).toHaveBeenCalledTimes(1);
    expect((await t.post({ requestKey: undefined })).status).toBe(202); // the 409 took no place
  });

  it("refuses a different body that arrives while the first is still starting", async () => {
    const t = setup();
    const [first, other] = await Promise.all([t.post(), t.post({ task: "y" })]);
    expect([first.status, other.status].sort()).toEqual([202, 409]);
    expect(t.run).toHaveBeenCalledTimes(1);
  });

  it("the order of the fields doesn't make a different body", async () => {
    const t = setup();
    const a = await t.send(`{"agent":"helper","task":"x","requestKey":"${KEY}","budgets":{"maxSteps":3,"maxWallClockMs":1000},"runtime":"fake"}`);
    const b = await t.send(`{ "runtime":"fake","budgets":{"maxWallClockMs":1000.0,"maxSteps":3},"requestKey":"${KEY}","task":"x","agent":"helper"}`);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(b.body.runId).toBe(a.body.runId);
  });

  it("another caller's key never returns this caller's run", async () => {
    const t = setup();
    const mine = await t.post({}, "one");
    const theirs = await t.post({}, "two");
    expect(theirs.status).toBe(202);
    expect(theirs.body.runId).not.toBe(mine.body.runId);
    expect((await t.post({ task: "y" }, "two")).status).toBe(409);
    expect((await t.post({}, "one")).body.runId).toBe(mine.body.runId);
  });

  describe("a start that was refused or failed frees its key", () => {
    it("after too many runs in progress", async () => {
      const t = setup({ held: true, http: { maxConcurrentRunsPerKey: 1 } });
      const going = await t.post({ requestKey: undefined });
      expect((await t.post()).status).toBe(429);
      t.finish();
      await vi.waitFor(() => expect(t.manager.get(going.body.runId)!.status).toBe("completed"));
      expect((await t.post()).status).toBe(202);
    });

    it("after a used-up week, also for a different body", async () => {
      const t = setup();
      expect((await t.post({ weeklyBudget: { ...week, cap: 0 } })).body.code).toBe("weekly_budget_used_up");
      expect((await t.post({ weeklyBudget: week })).status).toBe(202);
    });

    it("after an unknown agent", async () => {
      const t = setup();
      expect((await t.post({ agent: "nobody" })).status).toBe(404);
      expect((await t.post()).status).toBe(202);
    });

    it("after the runtime failed; requests that waited for that start get the same error", async () => {
      let broken = true;
      const t = setup({
        manager: {
          runtimeFor: async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (broken) throw new Error("no runtime");
            return t.runtime;
          },
        },
      });
      const both = await Promise.all([t.post(), t.post()]);
      expect(both.map((r) => r.status)).toEqual([500, 500]);
      broken = false;
      expect((await t.post()).status).toBe(202);
      expect(t.run).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["too short", "a".repeat(15)],
    ["too long", "a".repeat(129)],
    ["empty", ""],
    ["a space", "a".repeat(16) + " b"],
    ["a line break at the end", "a".repeat(16) + "\n"],
    ["not a string", 1234567890123456],
    ["null", null],
  ])("refuses a key that is %s, says the rule and starts nothing", async (_, requestKey) => {
    const t = setup();
    const res = await t.post({ requestKey });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid body. requestKey must be 16 to 128 characters: letters A to Z, digits, - and _.");
    expect(t.run).not.toHaveBeenCalled();
  });

  it.each([16, 128])("takes a key of %i characters", async (length) => {
    expect((await setup().post({ requestKey: "aZ0-_".padEnd(length, "x") })).status).toBe(202);
  });

  it("finds the run until 10 minutes after it ended, however long it ran", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup({ held: true });
    const first = await t.post();
    vi.setSystemTime(Date.now() + 3 * KEEP_ENDED_KEY_MS);
    expect((await t.post()).body.runId).toBe(first.body.runId);
    t.finish();
    await vi.waitFor(() => expect(t.manager.get(first.body.runId)!.status).toBe("completed"));
    vi.setSystemTime(Date.now() + KEEP_ENDED_KEY_MS - 1000);
    expect((await t.post()).body.runId).toBe(first.body.runId);
    vi.setSystemTime(Date.now() + 1000);
    expect((await t.post()).body.runId).not.toBe(first.body.runId);
  });

  it("answers 410 and starts nothing when the run is no longer kept", async () => {
    const t = setup({ manager: { keepRuns: 1 } });
    const first = await t.post({ wait: true });
    await t.post({ requestKey: undefined, wait: true });
    await t.post({ requestKey: undefined, wait: true });
    expect(await t.post({ wait: true })).toEqual({ status: 410, body: { error: expect.stringContaining("no longer kept"), code: "run_not_kept", runId: first.body.runId } });
    expect(t.run).toHaveBeenCalledTimes(3);
  });

  it("writes no key, task or run id to the log, and keeps the key out of the run's events", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const t = setup();
    const first = await t.post({ task: "private words" });
    await t.post({ task: "private words" });
    await t.post({ task: "other words" });
    await t.post({ requestKey: "bad key" });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(JSON.stringify(t.manager.get(first.body.runId))).not.toContain(KEY);
  });
});

describe("how many keys are held", () => {
  const start = (id: string) => ({ body: "b", run: Promise.resolve({ runId: id, ended: Promise.resolve() }) });

  it("at most 5000 ended ones: the first to end goes first, and a key whose run is going stays", () => {
    const keys = new RequestKeys();
    keys.hold("going", start("going")); // the oldest of all
    keys.hold("ends-last", start("ends-last"));
    for (let i = 0; i < MAX_ENDED_KEYS + 50; i++) {
      keys.hold(`k${i}`, start(`k${i}`));
      keys.end(`k${i}`);
    }
    keys.end("ends-last");
    expect(MAX_ENDED_KEYS).toBe(5000);
    expect(keys.size).toBe(MAX_ENDED_KEYS + 1);
    expect(keys.find("going")).toBeDefined();
    expect(keys.find("ends-last")).toBeDefined();
    expect(keys.find("k50")).toBeUndefined();
    expect(keys.find("k51")).toBeDefined();
  });

  it("drops every key past its 10 minutes at the next request with a key", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const keys = new RequestKeys();
    for (let i = 0; i < 100; i++) {
      keys.hold(`k${i}`, start(`k${i}`));
      keys.end(`k${i}`);
    }
    vi.setSystemTime(Date.now() + KEEP_ENDED_KEY_MS);
    keys.find("another");
    expect(keys.size).toBe(0);
  });

  it("over HTTP: past the maximum, the oldest ended key can start a run again and one still going can't", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const t = setup({ manager: { keepRuns: 10_000 }, http: { maxRequestsPerMinutePerKey: 10_000 } });
    t.run.mockImplementationOnce(async (o) => (await gate, answered(o.runId!)));
    const going = await t.post({ requestKey: "still-going-key-1" });
    const oldest = await t.post({ wait: true });
    for (let i = 0; i < MAX_ENDED_KEYS; i++) await t.post({ wait: true, requestKey: `filler-key-${i}-abcdef` });
    expect((await t.post({ requestKey: "still-going-key-1" })).body.runId).toBe(going.body.runId);
    expect((await t.post({ wait: true })).body.runId).not.toBe(oldest.body.runId);
    finish();
  });
});
