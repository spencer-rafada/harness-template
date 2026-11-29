/** The template's own loop: any model provider, full control, every line readable. */
import type { ModelProvider } from "../core/types.js";
import { runAgent } from "../core/loop.js";
import type { AgentRuntime } from "./types.js";

export function nativeRuntime(provider: ModelProvider, opts: { routing?: { plan?: ModelProvider } } = {}): AgentRuntime {
  return {
    id: `native:${provider.id}`,
    run: (o) => runAgent({ ...o, provider, routing: opts.routing }),
  };
}
