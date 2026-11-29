/**
 * Provider-neutral types. Nothing in here knows about Anthropic, OpenAI, or MCP.
 * Providers translate to/from these shapes; tools and sensors only see these shapes.
 */
import type { z } from "zod";

// ---------- Messages ----------

export type TextPart = { type: "text"; text: string };
export type ToolCallPart = { type: "tool_call"; id: string; name: string; input: unknown };
export type ToolResultPart = { type: "tool_result"; id: string; output: string; isError: boolean };

export type ContentPart = TextPart | ToolCallPart | ToolResultPart;

export type Message =
  | { role: "user"; content: Array<TextPart | ToolResultPart> }
  | { role: "assistant"; content: Array<TextPart | ToolCallPart> };

// ---------- Model provider (module: agent loop) ----------

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  inputSchema: Record<string, unknown>;
}

export interface CompletionRequest {
  /** Stable part of the prompt. Keep it identical across turns so prompt caching works. */
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export interface CompletionResponse {
  content: Array<TextPart | ToolCallPart>;
  stopReason: "end" | "tool_use" | "max_tokens" | "other";
  usage: Usage;
}

export interface ModelProvider {
  /** e.g. "anthropic:claude-sonnet-5-5" — used in traces. */
  readonly id: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

// ---------- Tools (module: tools) ----------

export interface ToolContext {
  runId: string;
  /** Folder for this run. Tools can write large outputs here (state module). */
  runDir: string;
  signal?: AbortSignal;
}

export interface Tool<I = any> {
  name: string;
  description: string;
  /** zod schema for input. Used for validation and to produce JSON Schema. */
  input?: z.ZodType<I>;
  /** Raw JSON Schema, for tools that come from elsewhere (e.g. MCP). Used when `input` is absent. */
  jsonSchema?: Record<string, unknown>;
  /** Read-only tools are safe to run without a policy check. Default: false. */
  readOnly?: boolean;
  run(input: I, ctx: ToolContext): Promise<string | ToolOutput>;
}

export interface ToolOutput {
  output: string;
  isError?: boolean;
}

/** One executed tool call, kept for sensors (e.g. "is every number grounded in a tool result?"). */
export interface ToolRecord {
  name: string;
  input: unknown;
  output: string;
  isError: boolean;
}

// ---------- Sensors (module: verification) ----------

export interface SensorContext {
  task: string;
  answer: string;
  toolRecords: ToolRecord[];
}

export interface SensorResult {
  pass: boolean;
  /** Written for the model: say what is wrong and how to fix it. */
  feedback?: string;
}

export interface Sensor {
  name: string;
  /** computational = code decides (fast, cheap, repeatable). inferential = a model decides. */
  kind: "computational" | "inferential";
  check(ctx: SensorContext): Promise<SensorResult>;
}

// ---------- Permissions (module: sandbox) ----------

export type PolicyDecision = { allow: true } | { allow: false; reason: string };

export interface Policy {
  /** Called before every non-read-only tool call. */
  check(toolName: string, input: unknown): PolicyDecision | Promise<PolicyDecision>;
}

// ---------- Budgets (module: agent loop) ----------

export interface Budgets {
  maxSteps: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxWallClockMs: number;
  /** Optional: only enforced when prices are configured. */
  maxCostUsd?: number;
  /** How many times the agent may retry after sensors fail. Keep it small (Stripe uses 1–2). */
  maxVerifyRetries: number;
  /** Same tool + same input this many times = loop. The harness tells the agent to change approach. */
  loopThreshold: number;
  /** Tool outputs longer than this are offloaded to a file (head + tail stay in context). */
  maxToolOutputChars: number;
  /** Max tokens per model response. */
  maxTokensPerResponse: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  maxSteps: 25,
  maxInputTokens: 400_000,
  maxOutputTokens: 40_000,
  maxWallClockMs: 5 * 60_000,
  maxVerifyRetries: 2,
  loopThreshold: 3,
  maxToolOutputChars: 8_000,
  maxTokensPerResponse: 4_096,
};

// ---------- Domain (everything domain-specific plugs in here) ----------

export interface DomainConfig {
  name: string;
  /** Short, hand-written instructions. Every line should trace back to a real failure. */
  instructions: string;
  tools: Tool[];
  sensors: Sensor[];
  /** Folder with skills/<name>/SKILL.md. Loaded on demand (progressive disclosure). */
  skillsDir?: string;
  policy?: Policy;
  budgets?: Partial<Budgets>;
  /** Path to evals/cases.json */
  evalsFile?: string;
}

// ---------- Run result ----------

export type RunStatus =
  | "completed"
  | "failed_verification"
  | "budget_exceeded"
  | "error";

export interface RunResult {
  runId: string;
  status: RunStatus;
  answer: string;
  reason?: string;
  steps: number;
  usage: Usage;
  costUsd?: number;
  toolRecords: ToolRecord[];
  traceFile: string;
  durationMs: number;
}
