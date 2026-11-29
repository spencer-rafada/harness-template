/**
 * Module: context — compaction.
 * When the context gets long, older turns are summarized. The full transcript is saved to a
 * file first (restorable compression), and errors + the plan are kept, so nothing that matters
 * is lost. Recent turns stay verbatim.
 */
import type { Message, ModelProvider } from "../core/types.js";
import type { RunStore } from "../state/run-store.js";

const SUMMARY_PROMPT = `Summarize the work so far for the same agent, who will continue the task.
Keep: facts found (with exact numbers and where they came from), decisions made, errors hit and what fixed them,
what is still left to do. Drop: chatter, repeated tool output. Be concise and specific.`;

export async function compactMessages(opts: {
  messages: Message[];
  provider: ModelProvider;
  keepRecent: number;
  store: RunStore;
}): Promise<{ messages: Message[]; summarized: number; transcriptPath: string } | undefined> {
  const { messages, keepRecent } = opts;
  // Keep messages[0] (the task). Tail must start with an assistant message so the
  // user/assistant alternation and tool_call -> tool_result pairs stay valid.
  let start = Math.max(1, messages.length - keepRecent);
  while (start < messages.length && messages[start]!.role !== "assistant") start++;
  if (start <= 2 || start >= messages.length) return undefined;

  const middle = messages.slice(1, start);
  const transcriptPath = opts.store.writeArtifact(`transcript-${Date.now()}.json`, JSON.stringify(messages, null, 2));

  const res = await opts.provider.complete({
    system: SUMMARY_PROMPT,
    messages: [{ role: "user", content: [{ type: "text", text: renderForSummary(middle) }] }],
    tools: [],
    maxTokens: 1_500,
  });
  const summary = res.content.map((p) => (p.type === "text" ? p.text : "")).join("").trim();

  const first = messages[0]!;
  const taskText = first.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  const compacted: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text:
            `${taskText}\n\n[Harness] Earlier work was compacted. Full transcript: ${transcriptPath} (use read_artifact if you need details).\n` +
            `Summary of earlier work:\n${summary}`,
        },
      ],
    },
    ...messages.slice(start),
  ];
  return { messages: compacted, summarized: middle.length, transcriptPath };
}

function renderForSummary(messages: Message[]): string {
  return messages
    .map((m) =>
      m.content
        .map((p) => {
          if (p.type === "text") return `${m.role}: ${p.text}`;
          if (p.type === "tool_call") return `tool_call ${p.name}(${JSON.stringify(p.input)})`;
          return `${p.isError ? "TOOL ERROR" : "tool_result"}: ${p.output.slice(0, 2_000)}`;
        })
        .join("\n"),
    )
    .join("\n");
}
