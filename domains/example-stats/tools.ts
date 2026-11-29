/**
 * Tools for the example domain: answer questions about match results.
 * Pattern to copy: a "describe" tool (what data exists) + a flexible "query" tool.
 * The model asks; code computes. Numbers come from code, never from the model.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { defineTool } from "../../src/index.js";

interface Match {
  match_id: number;
  team: string;
  opponent: string;
  map: string;
  rounds_won: number;
  rounds_lost: number;
  won: boolean;
}

const data: Match[] = JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"));
const COLUMNS = ["match_id", "team", "opponent", "map", "rounds_won", "rounds_lost", "won"] as const;

export const describeData = defineTool({
  name: "describe_data",
  description: "List the columns and the distinct values of text columns. Call this first.",
  input: z.object({}),
  readOnly: true,
  async run() {
    const distinct = (k: keyof Match) => [...new Set(data.map((r) => r[k]))].sort();
    return JSON.stringify(
      {
        table: "matches",
        rows: data.length,
        columns: COLUMNS,
        values: { team: distinct("team"), opponent: distinct("opponent"), map: distinct("map") },
        notes: "One row per map played, from the point of view of `team`.",
      },
      null,
      2,
    );
  },
});

export const query = defineTool({
  name: "query",
  description:
    "Filter matches, optionally group them, and compute a metric. Returns n (sample size) for every group. " +
    "Example: {filter:{team:'Falcons'}, group_by:'map', metric:'win_rate'}",
  input: z.object({
    filter: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("Exact-match filters, e.g. {team:'Falcons', map:'Mirage'}"),
    group_by: z.enum(["team", "opponent", "map"]).optional(),
    metric: z.enum(["count", "win_rate", "avg_rounds_won", "avg_rounds_lost"]),
  }),
  readOnly: true,
  async run({ filter, group_by, metric }) {
    for (const key of Object.keys(filter ?? {})) {
      if (!(COLUMNS as readonly string[]).includes(key))
        return { isError: true, output: `Unknown column "${key}". Columns: ${COLUMNS.join(", ")}.` };
    }
    const rows = data.filter((r) =>
      Object.entries(filter ?? {}).every(([k, v]) => String(r[k as keyof Match]).toLowerCase() === String(v).toLowerCase()),
    );
    if (!rows.length) return JSON.stringify({ n: 0, result: null, note: "No matches for this filter." });

    const groups = new Map<string, Match[]>();
    for (const r of rows) {
      const key = group_by ? String(r[group_by]) : "all";
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const compute = (g: Match[]) => {
      const n = g.length;
      const round = (x: number) => Math.round(x * 100) / 100;
      switch (metric) {
        case "count":
          return { n, value: n };
        case "win_rate": {
          const wins = g.filter((r) => r.won).length;
          return { n, wins, win_rate_pct: Math.round((wins / n) * 1000) / 10 };
        }
        case "avg_rounds_won":
          return { n, value: round(g.reduce((a, r) => a + r.rounds_won, 0) / n) };
        case "avg_rounds_lost":
          return { n, value: round(g.reduce((a, r) => a + r.rounds_lost, 0) / n) };
      }
    };
    const result = [...groups.entries()].map(([group, g]) => ({ group, ...compute(g) }));
    return JSON.stringify({ metric, filter: filter ?? {}, group_by: group_by ?? null, result }, null, 2);
  },
});

export const tools = [describeData, query];
