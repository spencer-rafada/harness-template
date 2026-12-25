/**
 * Works with OpenAI and any OpenAI-compatible API (OpenRouter, Ollama, vLLM, LM Studio, ...).
 * Set OPENAI_BASE_URL to point at another provider.
 */
import OpenAI from "openai";
import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  TextPart,
  ToolCallPart,
} from "../core/types.js";
import { openaiPricedAs } from "./prices.js";

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export class OpenAIProvider implements ModelProvider {
  readonly id: string;
  readonly pricedAs?: string;
  private client: OpenAI;
  /** OpenAI-compatible servers (Ollama, vLLM, LM Studio) expect max_tokens; OpenAI expects max_completion_tokens. */
  private compatible: boolean;

  constructor(private model: string, opts: { apiKey?: string; baseURL?: string } = {}) {
    this.id = `openai:${model}`;
    const baseURL = opts.baseURL ?? (process.env.OPENAI_BASE_URL || undefined);
    this.compatible = Boolean(baseURL);
    this.client = new OpenAI({
      // Local servers usually ignore the key, but the client needs one.
      apiKey: opts.apiKey ?? (process.env.OPENAI_API_KEY || (baseURL ? "local" : undefined)),
      baseURL,
      // Retries 429/5xx with backoff. Configure with HARNESS_MAX_RETRIES.
      maxRetries: Number(process.env.HARNESS_MAX_RETRIES ?? 3),
    });
    this.pricedAs = openaiPricedAs(model, this.client.baseURL);
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const messages: ChatMessage[] = [{ role: "system", content: req.system }];

    for (const m of req.messages) {
      if (m.role === "assistant") {
        const text = m.content
          .filter((p): p is TextPart => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        const calls = m.content.filter((p): p is ToolCallPart => p.type === "tool_call");
        messages.push({
          role: "assistant",
          content: text || null,
          ...(calls.length
            ? {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
                })),
              }
            : {}),
        });
      } else {
        for (const p of m.content) {
          if (p.type === "tool_result") {
            messages.push({
              role: "tool",
              tool_call_id: p.id,
              content: p.isError ? `ERROR: ${p.output}` : p.output,
            });
          } else {
            messages.push({ role: "user", content: p.text });
          }
        }
      }
    }

    const res = await this.client.chat.completions.create({
      model: this.model,
      ...(this.compatible ? { max_tokens: req.maxTokens } : { max_completion_tokens: req.maxTokens }),
      messages,
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function" as const,
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
    }, { signal: req.signal });

    const choice = res.choices[0];
    if (!choice) throw new Error("Provider returned no choices");
    const content: Array<TextPart | ToolCallPart> = [];
    if (choice.message.content) content.push({ type: "text", text: choice.message.content });
    for (const call of choice.message.tool_calls ?? []) {
      if (call.type !== "function") continue;
      let input: unknown = {};
      try {
        input = JSON.parse(call.function.arguments || "{}");
      } catch {
        // Keep the raw string; the tool registry will return a validation error the model can fix.
        input = { _unparsedArguments: call.function.arguments };
      }
      content.push({ type: "tool_call", id: call.id, name: call.function.name, input });
    }

    return {
      content,
      stopReason:
        choice.finish_reason === "tool_calls"
          ? "tool_use"
          : choice.finish_reason === "stop"
            ? "end"
            : choice.finish_reason === "length"
              ? "max_tokens"
              : "other",
      usage: {
        inputTokens: res.usage?.prompt_tokens ?? 0,
        outputTokens: res.usage?.completion_tokens ?? 0,
        cachedInputTokens: res.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        cacheWriteInputTokens: res.usage?.prompt_tokens_details?.cache_write_tokens ?? 0,
      },
    };
  }
}
