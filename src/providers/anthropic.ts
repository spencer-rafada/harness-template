import Anthropic from "@anthropic-ai/sdk";
import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  TextPart,
  ToolCallPart,
} from "../core/types.js";

export class AnthropicProvider implements ModelProvider {
  readonly id: string;
  readonly pricedAs: string;
  private client: Anthropic;

  constructor(private model: string, opts: { apiKey?: string } = {}) {
    this.id = `anthropic:${model}`;
    this.pricedAs = this.id;
    this.client = new Anthropic({
      apiKey: opts.apiKey ?? process.env.ANTHROPIC_API_KEY,
      // Retries 429/5xx with backoff. Configure with HARNESS_MAX_RETRIES.
      maxRetries: Number(process.env.HARNESS_MAX_RETRIES ?? 3),
    });
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const messages: Anthropic.MessageParam[] = req.messages.map((m) => {
      if (m.role === "assistant") {
        return {
          role: "assistant",
          content: m.content.map((p) =>
            p.type === "text"
              ? { type: "text" as const, text: p.text }
              : { type: "tool_use" as const, id: p.id, name: p.name, input: p.input ?? {} },
          ),
        };
      }
      return {
        role: "user",
        content: m.content.map((p) =>
          p.type === "text"
            ? { type: "text" as const, text: p.text }
            : {
                type: "tool_result" as const,
                tool_use_id: p.id,
                content: p.output,
                is_error: p.isError,
              },
        ),
      };
    });

    // Moving cache breakpoint on the newest block: the whole history so far is cached for the
    // next call (Manus: keep the prefix stable + append-only, and caching does the rest).
    const lastMsg = messages.at(-1);
    if (lastMsg && Array.isArray(lastMsg.content) && lastMsg.content.length) {
      const block = lastMsg.content.at(-1) as { cache_control?: { type: "ephemeral" } };
      block.cache_control = { type: "ephemeral" };
    }

    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      // Cache breakpoint on the stable system prompt (tools + system are cached together).
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      tools: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      })),
      messages,
    }, { signal: req.signal });

    const content: Array<TextPart | ToolCallPart> = [];
    for (const block of res.content) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      else if (block.type === "tool_use")
        content.push({ type: "tool_call", id: block.id, name: block.name, input: block.input });
    }

    return {
      content,
      stopReason:
        res.stop_reason === "tool_use"
          ? "tool_use"
          : res.stop_reason === "end_turn"
            ? "end"
            : res.stop_reason === "max_tokens"
              ? "max_tokens"
              : "other",
      usage: {
        inputTokens:
          res.usage.input_tokens +
          (res.usage.cache_read_input_tokens ?? 0) +
          (res.usage.cache_creation_input_tokens ?? 0),
        outputTokens: res.usage.output_tokens,
        cachedInputTokens: res.usage.cache_read_input_tokens ?? 0,
        cacheWriteInputTokens: res.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
}
