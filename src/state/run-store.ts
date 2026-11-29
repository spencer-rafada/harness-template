/**
 * Module: state.
 * Each run gets a folder: .runs/<runId>/
 *   trace.jsonl      every event (observability)
 *   artifacts/       offloaded tool outputs and files the agent writes
 *   result.json      final result
 * Files are the agent's durable memory. Context is just a window onto them.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool } from "../tools/registry.js";

export interface RunStore {
  runId: string;
  runDir: string;
  artifactsDir: string;
  writeArtifact(name: string, content: string): string;
  writeResult(result: unknown): void;
}

export function createRunStore(baseDir = ".runs", runId = newRunId()): RunStore {
  const runDir = resolve(baseDir, runId);
  const artifactsDir = join(runDir, "artifacts");
  mkdirSync(artifactsDir, { recursive: true });
  return {
    runId,
    runDir,
    artifactsDir,
    writeArtifact(name, content) {
      const path = join(artifactsDir, name);
      writeFileSync(path, content);
      return relative(runDir, path);
    },
    writeResult(result) {
      writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2));
    },
  };
}

function newRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${ts}-${randomUUID().slice(0, 6)}`;
}

/**
 * Restorable compression: big tool outputs go to a file. Context keeps head + tail + the path,
 * so nothing is lost — the agent can read the rest with read_artifact.
 */
export function offloadIfLarge(store: RunStore, toolName: string, output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  const path = store.writeArtifact(`${toolName}-${Date.now()}.txt`, output);
  const half = Math.floor(maxChars / 2);
  return [
    output.slice(0, half),
    `\n…[${output.length - maxChars} chars omitted. Full output saved to ${path}. Use read_artifact to see more.]…\n`,
    output.slice(-half),
  ].join("");
}

export function readArtifactTool(store: RunStore) {
  return defineTool({
    name: "read_artifact",
    description: "Read part of a file saved in this run (for example an offloaded tool output).",
    input: z.object({
      path: z.string().describe("Path shown in the tool output, e.g. artifacts/query-123.txt"),
      offset: z.number().int().min(0).default(0).describe("Character offset to start at"),
      limit: z.number().int().min(1).max(20_000).default(4_000).describe("Number of characters"),
    }),
    readOnly: true,
    async run({ path, offset, limit }) {
      const full = resolve(store.runDir, path);
      if (!full.startsWith(store.runDir)) return { isError: true, output: "Path must be inside this run's folder." };
      if (!existsSync(full)) return { isError: true, output: `No file at ${path}.` };
      const text = readFileSync(full, "utf8");
      const slice = text.slice(offset, offset + limit);
      const more = offset + limit < text.length ? `\n[${text.length - offset - limit} more chars. Next offset: ${offset + limit}]` : "";
      return slice + more;
    },
  });
}
