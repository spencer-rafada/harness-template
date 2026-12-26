import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockProvider, nativeRuntime, runEvals, type AgentConfig } from "../src/index.js";
import { compareReports } from "../src/evals/compare.js";

describe("compare", () => {
  it("shows the latest report per model, best first, and skips ablation runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-cmp-"));
    const evalsFile = join(dir, "cases.json");
    writeFileSync(evalsFile, JSON.stringify([{ id: "a", task: "say ok", checks: [{ type: "contains", value: "ok" }], tags: ["smoke"] }]));
    const agent: AgentConfig = { name: "cmp", instructions: "x", tools: [], sensors: [], evalsFile };
    const model = (id: string, text: string) => {
      const p = new MockProvider(() => ({ text }));
      (p as any).id = id;
      return nativeRuntime(p);
    };
    await runEvals({ agent, runtime: model("old-model", "nope"), runsDir: dir, quiet: true });
    await runEvals({ agent, runtime: model("new-model", "ok"), runsDir: dir, quiet: true });
    await runEvals({ agent, runtime: model("new-model", "ok"), runsDir: dir, quiet: true, without: ["sensors"] });
    const rows = compareReports("cmp", dir);
    expect(rows.map((r) => r.provider)).toEqual(["native:new-model", "native:old-model"]);
    expect(rows[0]!.passRate).toBe(1);
  });

  it("keeps every report written in the same millisecond, in order, beside reports saved earlier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-cmp-"));
    const evalsFile = join(dir, "cases.json");
    writeFileSync(evalsFile, JSON.stringify([{ id: "a", task: "say ok", checks: [{ type: "contains", value: "ok" }] }]));
    const agent: AgentConfig = { name: "cmp", instructions: "x", tools: [], sensors: [], evalsFile };
    const run = (id: string, text: string) => {
      const p = new MockProvider(() => ({ text }));
      (p as any).id = id;
      return runEvals({ agent, runtime: nativeRuntime(p), runsDir: dir, quiet: true });
    };
    const reports = join(dir, "evals", "cmp");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T10:00:00.123Z") });
    try {
      await run("saved-model", "ok");
      const [saved] = readdirSync(reports);
      expect(saved).toBe("2026-12-01T10-00-00-123Z.json"); // the name every existing report has
      const before = readFileSync(join(reports, saved!), "utf8");
      await run("one-model", "ok");
      for (let i = 0; i < 10; i++) await run("same-model", "nope");
      await run("same-model", "ok");
      expect(readdirSync(reports)).toHaveLength(13);
      expect(readFileSync(join(reports, saved!), "utf8")).toBe(before);
    } finally {
      vi.useRealTimers();
    }
    const rows = compareReports("cmp", dir);
    expect(rows.map((r) => [r.provider, r.passRate]).sort()).toEqual([
      ["native:one-model", 1], ["native:same-model", 1], ["native:saved-model", 1],
    ]);
  });
});
