import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { MockProvider, askFor, defineTool, nativeRuntime, type AgentConfig, type AgentRuntime } from "../src/index.js";
import { deleteOldRuns, startRunCleanup, type RunCleanupOptions } from "../src/state/run-cleanup.js";
import { RUN_ID, createRunStore, newRunId } from "../src/state/run-store.js";
import { RunManager } from "../surfaces/core/run-manager.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-22T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const A = "2026-01-02T03-04-05-aaaaaa";
const B = "2026-01-02T03-04-05-bbbbbb";

/** Holds the runs folder and anything outside it. Every path in this file is inside it. */
let box: string;
let runsDir: string;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "harness-cleanup-"));
  runsDir = join(box, "runs");
  mkdirSync(runsDir);
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(box, { recursive: true, force: true });
});

function write(path: string, at: Date) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  utimesSync(path, at, at);
}

/** A run folder whose only file was last written `days` ago. Returns its path. */
function run(id: string, days: number, dir = runsDir) {
  write(join(dir, id, "trace.jsonl"), daysAgo(days));
  return join(dir, id);
}

/** Sets the date of everything in a folder, and of the folder. */
function age(path: string, at: Date) {
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name), at);
  utimesSync(path, at, at);
}

/** Lets a check that has started finish: it takes one turn per folder. */
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

const options = (over: Partial<RunCleanupOptions> = {}): RunCleanupOptions => ({ runsDir, days: 30, going: () => [], now: () => NOW, ...over });
const clean = (over?: Partial<RunCleanupOptions>) => deleteOldRuns(options(over));

describe("the age of a run folder", () => {
  it("deletes one last written 31 days ago, and keeps 29 days, exactly 30 days and a future date", async () => {
    const old = run(A, 31);
    const kept = [run(B, 29), run("2026-01-02T03-04-05-cccccc", 30), run("2026-01-02T03-04-05-dddddd", -5)];
    await clean();
    expect(existsSync(old)).toBe(false);
    expect(kept.map((p) => existsSync(p))).toEqual([true, true, true]);
    expect(log).not.toHaveBeenCalled();
  });

  it("goes by the newest file, not by the folder's own date", async () => {
    const fresh = run(A, 1);
    utimesSync(fresh, daysAgo(400), daysAgo(400));
    const deep = run(B, 400);
    write(join(deep, "artifacts", "sub", "out.txt"), daysAgo(1));
    for (const p of ["artifacts/sub", "artifacts", ""]) utimesSync(join(deep, p), daysAgo(400), daysAgo(400));
    await clean();
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(deep)).toBe(true);
  });

  it("goes by the folder dates when there is no file", async () => {
    for (const [id, days] of [[A, 31], [B, 29]] as const) {
      mkdirSync(join(runsDir, id, "artifacts"), { recursive: true });
      age(join(runsDir, id), daysAgo(days));
    }
    await clean();
    expect(readdirSync(runsDir)).toEqual([B]);
  });
});

describe("what is not a run folder", () => {
  it("never touches budgets/", async () => {
    write(join(runsDir, "budgets", "abc.json"), daysAgo(400));
    age(join(runsDir, "budgets"), daysAgo(400));
    const old = run(A, 31);
    await clean();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(runsDir, "budgets", "abc.json"))).toBe(true);
  });

  it("keeps every other name", async () => {
    const names = ["evals", "improve", "notes", `${A}.bak`, `x${A}`, `${A}0`, A.toUpperCase(), "2026-01-02T03-04-05", "2026-01-02T03-04-05-gggggg"];
    for (const name of names) run(name, 400);
    await clean();
    expect(readdirSync(runsDir).sort()).toEqual([...names].sort());
  });

  it("keeps a file named like a run id", async () => {
    write(join(runsDir, A), daysAgo(400));
    await clean();
    expect(existsSync(join(runsDir, A))).toBe(true);
  });

  it("matches the ids that runs get", () => {
    expect(newRunId()).toMatch(RUN_ID);
    expect(basename(createRunStore(runsDir).runDir)).toMatch(RUN_ID);
  });
});

describe("links", () => {
  /** utimesSync sets the date of a link's target, not the link's own. So the clock moves instead. */
  const afterLinks = () => new Date(Date.now() + 31 * DAY);

  it("keeps a link named like a run id, and what it points to", async () => {
    const targets = [run("elsewhere", 400, box), run("notes", 400)];
    symlinkSync(targets[0]!, join(runsDir, A));
    symlinkSync(targets[1]!, join(runsDir, B));
    await clean({ now: afterLinks });
    for (const id of [A, B]) expect(lstatSync(join(runsDir, id)).isSymbolicLink()).toBe(true);
    for (const target of targets) expect(existsSync(join(target, "trace.jsonl"))).toBe(true);
  });

  it("deletes a link inside an old run folder, but not what it points to", async () => {
    const outside = run("elsewhere", 400, box);
    const old = run(A, 400);
    symlinkSync(outside, join(old, "link"));
    await clean({ now: afterLinks });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(outside, "trace.jsonl"))).toBe(true);
  });

  it("works when the runs folder itself is a link", async () => {
    const old = run(A, 31);
    symlinkSync(runsDir, join(box, "linked"));
    await clean({ runsDir: join(box, "linked") });
    expect(existsSync(old)).toBe(false);
  });

  it("deletes nothing elsewhere when the runs folder becomes a link during a check", async () => {
    const other = join(box, "other");
    for (const id of [A, B]) {
      run(id, 31);
      run(id, 31, other);
    }
    let swapped = false;
    await clean({
      remove: (path) => {
        rmSync(path, { recursive: true });
        if (swapped) return;
        swapped = true;
        renameSync(runsDir, join(box, "moved"));
        symlinkSync(other, runsDir);
      },
    });
    expect(swapped).toBe(true);
    expect(readdirSync(other).sort()).toEqual([A, B]);
  });
});

describe("runs that are still going", () => {
  const pay = defineTool({
    name: "pay",
    description: "Sends a payment for one order.",
    input: z.object({}),
    async run() {
      return "paid";
    },
  });
  const agent: AgentConfig = {
    name: "clerk",
    instructions: "Pay.",
    tools: [pay],
    sensors: [],
    policy: askFor([{ tool: "pay", reason: "Moves money" }]),
  };
  const managerWith = (runtime: AgentRuntime) => new RunManager({ agents: { clerk: agent }, runtimeFor: () => runtime, runsDir, now: () => clock });
  let clock = NOW;
  /** One check, started the way the server starts it. */
  const check = async (m: RunManager) => {
    const stop = m.startCleanup(30);
    await settle();
    stop();
  };

  it("keeps a run waiting for an approval, and deletes the same folder once it has ended", async () => {
    clock = NOW;
    const m = managerWith(nativeRuntime(new MockProvider([{ toolCalls: [{ name: "pay", input: {} }] }, { text: "Done." }])));
    const { runId, done } = await m.start({ agent: "clerk", task: "Pay order 1" });
    const dir = join(runsDir, runId);
    await vi.waitFor(() => expect(m.get(runId)!.pendingApprovals).toHaveLength(1));
    age(dir, daysAgo(31));
    await check(m);
    expect(existsSync(join(dir, "trace.jsonl"))).toBe(true);

    m.resolveApproval(runId, m.get(runId)!.pendingApprovals[0]!.approvalId, true);
    expect((await done).status).toBe("completed");
    age(dir, daysAgo(31));
    await check(m);
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps a going run and the folders written since it started, such as a sub-agent's", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const native = nativeRuntime(new MockProvider([{ text: "Done." }]));
    const m = managerWith({ id: "test", run: async (o) => (createRunStore(o.runsDir, o.runId), await gate, native.run(o)) });
    const { runId, done } = await m.start({ agent: "clerk", task: "Pay order 1" });
    const startedAt = new Date(m.get(runId)!.startedAt);
    const going = join(runsDir, runId);
    age(going, new Date(startedAt.getTime() - DAY));
    const since = run(A, 0);
    age(since, new Date(startedAt.getTime() + 1000));
    const before = run(B, 0);
    age(before, new Date(startedAt.getTime() - 1000));
    clock = new Date(startedAt.getTime() + 40 * DAY);

    await check(m);
    expect([going, since, before].map((p) => existsSync(p))).toEqual([true, true, false]);

    release();
    await done;
    await check(m);
    expect(readdirSync(runsDir)).toEqual([]);
  });
});

describe("checks right before each delete", () => {
  /** Deletes for real, then calls `then` with the id of the folder that is still there. */
  const removeThen = (then: (other: string) => void) => (path: string) => {
    rmSync(path, { recursive: true });
    const [other] = readdirSync(runsDir);
    if (other) then(other);
  };

  it("reads the age again: a folder written while another was deleted stays", async () => {
    run(A, 31);
    run(B, 31);
    let written = "";
    await clean({ remove: removeThen((other) => run((written = other), 0)) });
    expect(readdirSync(runsDir)).toEqual([written]);
  });

  it("reads which runs are going again: a run that started while another was deleted stays", async () => {
    run(A, 31);
    run(B, 31);
    const going: Array<{ runId: string; startedAt: string }> = [];
    await clean({ going: () => going, remove: removeThen((other) => going.push({ runId: other, startedAt: NOW.toISOString() })) });
    expect(readdirSync(runsDir)).toEqual([going[0]!.runId]);
  });
});

describe("failures", () => {
  it("logs the run id only, deletes the others, and tries again at the next check", async () => {
    run(A, 31);
    run(B, 31);
    const remove = (path: string) => {
      if (path.endsWith(A)) throw new Error(`EACCES: permission denied, rmdir '${path}'`);
      rmSync(path, { recursive: true });
    };
    await clean({ remove });
    expect(readdirSync(runsDir)).toEqual([A]);
    expect(log.mock.calls).toEqual([[`[run-cleanup] could not delete the folder of run ${A}`]]);
    await clean();
    expect(readdirSync(runsDir)).toEqual([]);
  });

  it("says nothing when there is no runs folder yet", async () => {
    await clean({ runsDir: join(box, "missing") });
    expect(log).not.toHaveBeenCalled();
  });

  it("logs a runs folder it can't read, without its path", async () => {
    write(join(box, "file"), NOW);
    await clean({ runsDir: join(box, "file") });
    expect(log.mock.calls).toEqual([["[run-cleanup] could not read the runs folder"]]);
  });
});

describe("startRunCleanup", () => {
  const useFakeTimers = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

  it("checks at start and every 24 hours until stopped", async () => {
    useFakeTimers();
    const { days: _, ...rest } = options();
    run(A, 31);
    const stop = startRunCleanup({ ...rest, days: 30 });
    await settle();
    expect(readdirSync(runsDir)).toEqual([]);

    for (const id of [A, B]) {
      run(id, 31);
      vi.advanceTimersByTime(DAY - 1);
      await settle();
      expect(readdirSync(runsDir)).toEqual([id]);
      vi.advanceTimersByTime(1);
      await settle();
      expect(readdirSync(runsDir)).toEqual([]);
    }

    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing when days is unset: no timer, no read, no delete", async () => {
    useFakeTimers();
    const old = run(A, 4000);
    startRunCleanup({ ...options(), days: undefined });
    // Reading a file as the runs folder logs an error, as "failures" shows, so silence means no read.
    write(join(box, "file"), NOW);
    startRunCleanup({ ...options(), runsDir: join(box, "file"), days: undefined });
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(old)).toBe(true);
  });
});
