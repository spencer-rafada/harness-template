import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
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
});
