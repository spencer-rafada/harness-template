/**
 * Scripted provider for tests and offline development. No API key, no cost.
 * Each call returns the next scripted turn (or calls your function).
 */
import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  TextPart,
  ToolCallPart,
} from "../core/types.js";

export type ScriptedTurn =
  | { text: string }
  | { toolCalls: Array<{ name: string; input: unknown }>; text?: string };

export class MockProvider implements ModelProvider {
  readonly id = "mock:scripted";
  readonly requests: CompletionRequest[] = [];
  private i = 0;
  private ids = 0;

  constructor(
    private script: ScriptedTurn[] | ((req: CompletionRequest, turn: number) => ScriptedTurn),
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    const turn =
      typeof this.script === "function"
        ? this.script(req, this.i)
        : (this.script[Math.min(this.i, this.script.length - 1)] ?? { text: "" });
    this.i++;

    const content: Array<TextPart | ToolCallPart> = [];
    if ("toolCalls" in turn) {
      if (turn.text) content.push({ type: "text", text: turn.text });
      for (const c of turn.toolCalls)
        content.push({ type: "tool_call", id: `call_${++this.ids}`, name: c.name, input: c.input });
    } else {
      content.push({ type: "text", text: turn.text });
    }

    return {
      content,
      stopReason: "toolCalls" in turn ? "tool_use" : "end",
      usage: { inputTokens: 100, outputTokens: 20 },
    };
  }
}
