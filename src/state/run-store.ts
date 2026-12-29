/**
 * Module: state.
 * Each run gets a folder: .runs/<runId>/
 *   trace.jsonl      every event (observability)
 *   state.json       task, messages, tool records, plan — saved every step so a run can be resumed
 *   plan.json        the agent's plan, when planning is on
 *   artifacts/       offloaded tool outputs, transcripts, files the agent writes
 *   result.json      final result
 * Next to the run folders, budgets/ holds the weekly question counts (weekly-budget.ts).
 * The HTTP server can delete old run folders (run-cleanup.ts).
 * Files are the agent's durable memory. Context is just a window onto them.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Message, Plan, ToolRecord } from "../core/types.js";
import { defineTool } from "../tools/registry.js";

export interface RunState {
  agent: string;
  task: string;
  /** What the first message opens with, when the agent's `modelTask` chose another text than the task. */
  modelTask?: string;
  messages: Message[];
  /** The calls of every finished tool step, kept even when `messages` is compacted. Missing in files saved before this field existed. */
  toolRecords?: ToolRecord[];
  plan?: Plan;
  verifyRetries: number;
}

export interface RunStore {
  runId: string;
  runDir: string;
  artifactsDir: string;
  writeArtifact(name: string, content: string): string;
  writeResult(result: unknown): void;
  saveState(state: RunState): void;
  loadState(): RunState | undefined;
}

export function createRunStore(baseDir = ".runs", runId = newRunId()): RunStore {
  const runDir = resolve(baseDir, runId);
  const artifactsDir = join(runDir, "artifacts");
  mkdirSync(artifactsDir, { recursive: true });
  const stateFile = join(runDir, "state.json");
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
    saveState(state) {
      writeFileSync(stateFile, JSON.stringify(state));
    },
    loadState() {
      return existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as RunState) : undefined;
    },
  };
}

/** The names `newRunId` makes. Cleanup deletes only folders that match, so change the two together. */
export const RUN_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$/;

export function newRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${ts}-${randomUUID().slice(0, 6)}`;
}

/**
 * Restorable compression: big tool outputs go to a file. Context keeps head + tail + the path,
 * so nothing is lost — the agent can read the rest with read_artifact.
 */
export function offloadIfLarge(store: RunStore, toolName: string, output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  const path = store.writeArtifact(`${toolName}-${Date.now()}-${randomUUID().slice(0, 4)}.txt`, output);
  const half = Math.floor(maxChars / 2);
  return [
    output.slice(0, half),
    `\n…[${output.length - maxChars} chars omitted. Full output saved to ${path}. Use read_artifact to see more.]…\n`,
    output.slice(-half),
  ].join("");
}

/** `artifactsOnly`: not the run folder's own files, such as state.json, which hold the whole task. */
export function readArtifactTool(store: RunStore, artifactsOnly = false) {
  const root = artifactsOnly ? store.artifactsDir : store.runDir;
  return defineTool({
    name: "read_artifact",
    description: "Read part of a file saved in this run (for example an offloaded tool output or a transcript).",
    input: z.object({
      path: z.string().describe("Path shown in the tool output, e.g. artifacts/query-123.txt"),
      offset: z.number().int().min(0).default(0).describe("Character offset to start at"),
      limit: z.number().int().min(1).max(20_000).default(4_000).describe("Number of characters"),
    }),
    readOnly: true,
    async run({ path, offset, limit }) {
      const full = resolve(store.runDir, path);
      if (!full.startsWith(root + sep)) return { isError: true, output: `Path must be inside this run's ${artifactsOnly ? "artifacts/ " : ""}folder.` };
      if (!existsSync(full)) return { isError: true, output: `No file at ${path}.` };
      const text = readFileSync(full, "utf8");
      const slice = text.slice(offset, offset + limit);
      const more =
        offset + limit < text.length ? `\n[${text.length - offset - limit} more chars. Next offset: ${offset + limit}]` : "";
      return slice + more;
    },
  });
}
