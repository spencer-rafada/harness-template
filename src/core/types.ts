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
  /**
   * Fires when the run's time is up or its caller aborts. Pass it to the client, so the request
   * stops too. The run doesn't wait for a provider that ignores it.
   */
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Read from the cache. Part of inputTokens. */
  cachedInputTokens?: number;
  /** Written to the cache. Part of inputTokens, and never also in cachedInputTokens. */
  cacheWriteInputTokens?: number;
}

export interface CompletionResponse {
  content: Array<TextPart | ToolCallPart>;
  stopReason: "end" | "tool_use" | "max_tokens" | "other";
  usage: Usage;
}

export interface ModelProvider {
  /** e.g. "anthropic:claude-sonnet-5-5" — used in traces. */
  readonly id: string;
  /** Which entry of the table in src/providers/prices.ts this model costs. Leave it out when none applies: the prices in the settings are used. */
  readonly pricedAs?: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

// ---------- Tools (module: tools) ----------

export interface ToolContext {
  runId: string;
  /** Folder for this run. Tools can write large outputs here (state module). */
  runDir: string;
  signal?: AbortSignal;
  /** The provider running this agent. Sub-agent tools use it by default. */
  provider?: ModelProvider;
  /** Where runs are stored. Sub-agents write their runs here too. */
  runsDir?: string;
  /** Sub-agent depth (0 = top-level agent). */
  depth?: number;
}

export interface Tool<I = any> {
  name: string;
  description: string;
  /** zod schema for input. Used for validation and to produce JSON Schema. */
  input?: z.ZodType<I>;
  /** Raw JSON Schema, for tools that come from elsewhere (e.g. MCP). Used when `input` is absent. */
  jsonSchema?: Record<string, unknown>;
  /** Read-only tools are safe to run without a policy check, and in parallel. Default: false. */
  readOnly?: boolean;
  /** Overrides budgets.toolTimeoutMs for this tool. */
  timeoutMs?: number;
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

// ---------- Plan (module: context — recitation / sprint contract) ----------

export interface PlanStep {
  step: string;
  status: "todo" | "doing" | "done";
}

export interface Plan {
  steps: PlanStep[];
  /** What "done" means for this task, agreed before acting. Judges check against it. */
  acceptanceCriteria: string[];
}

// ---------- Sensors (module: verification) ----------

export interface SensorContext {
  task: string;
  answer: string;
  toolRecords: ToolRecord[];
  /** The agent's plan and acceptance criteria, when the agent uses planning. */
  plan?: Plan;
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

export type PolicyDecision =
  | { allow: true }
  | { allow: false; reason: string }
  /** Pause and ask a human (see Approver). Denied if no approver is configured. */
  | { allow: "ask"; reason: string };

export interface Policy {
  /** Called before every non-read-only tool call. */
  check(toolName: string, input: unknown): PolicyDecision | Promise<PolicyDecision>;
}

export interface ApprovalRequest {
  runId: string;
  toolName: string;
  input: unknown;
  reason: string;
}

/** A human (CLI prompt, Slack button, web modal) approves or rejects a risky action. */
export interface Approver {
  approve(req: ApprovalRequest): Promise<{ approved: boolean; note?: string }>;
}

// ---------- Hooks (module: agent loop — middleware) ----------

export interface HookContext {
  runId: string;
  runDir: string;
  task: string;
  step: number;
  usage: Usage;
}

/** What onFinish can say about a completed run. */
export interface FinishSignal {
  /** false = the run doesn't use up a question in a weekly budget (e.g. the data can't answer it). */
  counts?: boolean;
  /**
   * The run's structured output. It becomes `RunResult.output`, held as its JSON (a Date is a
   * string there). An output that can't be written as JSON fails the run. Undefined = no output.
   */
  output?: unknown;
}

/**
 * Deterministic code around the model. Return values are optional.
 * Keep hooks silent on success: only add text when it changes what the agent should do.
 */
export interface Hooks {
  /** Add facts to the first user message (environment, data freshness, user profile...). */
  onStart?(ctx: HookContext): Promise<string | void> | string | void;
  /** Called before every model call. Return text to add as a note to the agent. */
  beforeModel?(ctx: HookContext): Promise<string | void> | string | void;
  /** Called after each tool call. Return text to append to that tool's result. */
  afterTool?(ctx: HookContext, record: ToolRecord): Promise<string | void> | string | void;
  /** Called on a final answer, before sensors. Return text to send back instead of finishing. */
  beforeFinish?(ctx: HookContext, answer: string): Promise<string | void> | string | void;
  /**
   * Called once, on the answer of a run that is about to complete (after sensors pass).
   * `answer` is the model's text, placeholders included; use `toolRecords` to fill them (fillClaims).
   * What it returns never changes the run's `answer`.
   * If it throws, the run ends with status "error" and its message. It has no time limit of its
   * own: until it returns, the run stays open and keeps its place in a weekly budget.
   */
  onFinish?(ctx: HookContext, answer: string, toolRecords: ToolRecord[]): Promise<FinishSignal | void> | FinishSignal | void;
  /**
   * Called once, when a run reaches one of its limits. `lastText` is the model's last text, or on the SDK
   * runtimes the last answer the checks saw; "" when there is none. Return an answer to give in place of none. It goes through beforeFinish and the sensors like any
   * other, once: when it passes, the run is completed, `reason` still names the limit, and onFinish runs.
   * Return nothing and the run ends as budget_exceeded. So does one whose answer fails or whose hook throws.
   */
  onLimit?(ctx: HookContext, lastText: string, toolRecords: ToolRecord[]): Promise<string | void> | string | void;
  /** Every trace event, for live UIs or external logging. */
  onEvent?(event: Record<string, unknown>): void;
}

// ---------- Budgets (module: agent loop) ----------

export interface Budgets {
  maxSteps: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxWallClockMs: number;
  /** Optional. Which runtimes enforce it, and what they need: `costCapProblem` in src/runtimes/index.ts. */
  maxCostUsd?: number;
  /** How many times the agent may retry after sensors fail. Keep it small (Stripe uses 1–2). */
  maxVerifyRetries: number;
  /** Same tool + same input this many times = loop. The harness tells the agent to change approach. */
  loopThreshold: number;
  /** Same tool this many times with ANY input = likely stuck (LangChain's per-file edit count). */
  maxCallsPerTool: number;
  /** Tool outputs longer than this are offloaded to a file (head + tail stay in context). */
  maxToolOutputChars: number;
  /** Max tokens per model response. */
  maxTokensPerResponse: number;
  /** Default timeout for one tool call. */
  toolTimeoutMs: number;
  /** At this fraction of steps or time, tell the agent to wrap up and verify. 0 disables. */
  warnAtFraction: number;
  /** The same warning, at this fraction of `maxCostUsd` or `maxInputTokens`. Native runtime only. Default 0: off. */
  warnAtSpendFraction: number;
  /** When one request's input passes this many tokens, older turns are compacted. 0 disables. */
  compactAtInputTokens: number;
  /** How many recent messages to keep verbatim when compacting. */
  compactKeepRecent: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  maxSteps: 25,
  maxInputTokens: 400_000,
  maxOutputTokens: 40_000,
  maxWallClockMs: 5 * 60_000,
  maxVerifyRetries: 2,
  loopThreshold: 3,
  maxCallsPerTool: 12,
  maxToolOutputChars: 8_000,
  maxTokensPerResponse: 4_096,
  toolTimeoutMs: 60_000,
  warnAtFraction: 0.75,
  warnAtSpendFraction: 0,
  compactAtInputTokens: 120_000,
  compactKeepRecent: 6,
};

// ---------- Agent (everything domain-specific plugs in here) ----------

export interface AgentConfig {
  name: string;
  /** One line: what this agent does and when to use it. Shown in surfaces (API, MCP, chat). */
  description?: string;
  /** Short, hand-written instructions. Every line should trace back to a real failure. */
  instructions: string;
  /**
   * The text the model reads in place of the task, such as one field of a JSON task. Hooks, sensors, the
   * trace and the saved state still get the task, and read_artifact opens only artifacts/. Keep it free of side effects: a resumed run calls it again.
   */
  modelTask?(task: string): string;
  tools: Tool[];
  sensors: Sensor[];
  /** Folder with skills/<name>/SKILL.md. Loaded on demand (progressive disclosure). */
  skillsDir?: string;
  policy?: Policy;
  hooks?: Hooks;
  budgets?: Partial<Budgets>;
  /**
   * Planning: adds an update_plan tool (todo list kept at the end of context).
   * "required" also makes the agent write a plan with acceptance criteria before other tools
   * (a sprint contract) — inferential sensors then judge against those criteria.
   */
  planning?: "off" | "optional" | "required";
  /** Path to evals/cases.json */
  evalsFile?: string;
  /** Checks an eval case can name: `{ "type": "custom", "name": "<key>" }`. */
  evalChecks?: Record<string, EvalCheck>;
}

// ---------- Eval checks (module: evals) ----------

/** Code that scores one eval run. When it fails, `feedback` is printed and saved in the report. */
export type EvalCheck = (ctx: { caseId: string; task: string; result: RunResult }) => SensorResult | Promise<SensorResult>;

// ---------- Run result ----------

export type RunStatus =
  | "completed"
  | "failed_verification"
  | "budget_exceeded"
  | "error";

export interface RunResult {
  runId: string;
  status: RunStatus;
  /** The model's text, or what onLimit gave at a limit. onFinish doesn't change it. */
  answer: string;
  /** From onFinish: the run's structured output, as plain JSON data. */
  output?: unknown;
  reason?: string;
  /** From onFinish: false = completed, but doesn't count toward a weekly budget. */
  counts?: boolean;
  steps: number;
  usage: Usage;
  costUsd?: number;
  /** cachedInputTokens / inputTokens — Manus calls this the #1 production metric. */
  cacheHitRate: number;
  /** Includes the calls saved before a resume. */
  toolRecords: ToolRecord[];
  plan?: Plan;
  traceFile: string;
  durationMs: number;
}
