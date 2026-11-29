/**
 * Surface: Discord bot. Mention the bot with a task; it shows live progress, asks for
 * approval with buttons when a policy says "ask", and replies with the checked answer.
 *
 *   DISCORD_TOKEN=...            bot token (Discord Developer Portal)
 *   DISCORD_AGENT=example-stats  default agent; or start the message with "agent-name:"
 *   DISCORD_APPROVER_ROLE=...    optional role id allowed to approve (default: the requester)
 *
 * Run:  npm run serve:discord
 * The same pattern works for Slack (Bolt), Telegram, WhatsApp, or email: map the channel's
 * message → manager.start(), events → message edits, buttons → manager.resolveApproval().
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
} from "discord.js";
import type { RunManager } from "../core/run-manager.js";

const LIMIT = 1_900;

export function startDiscordBot(manager: RunManager, opts: { token: string; defaultAgent?: string; approverRoleId?: string }) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
  });
  const agents = new Set(manager.listAgents().map((a) => a.name));
  const requester = new Map<string, string>(); // runId -> user id

  client.on(Events.MessageCreate, async (msg: Message) => {
    if (msg.author.bot || !client.user || !msg.mentions.has(client.user)) return;
    let text = msg.content.replace(/<@!?\d+>/g, "").trim();
    let agent = opts.defaultAgent;
    const prefix = text.match(/^([a-z0-9-]+):\s*/i);
    if (prefix && agents.has(prefix[1]!)) {
      agent = prefix[1]!;
      text = text.slice(prefix[0].length);
    }
    if (!agent || !text) {
      await msg.reply(`Tell me what to do. Agents: ${[...agents].join(", ")}. Example: \`@bot ${[...agents][0]}: your task\``);
      return;
    }

    const status = await msg.reply("Working on it…");
    try {
      const { runId, done } = await manager.start({ agent, task: text, user: `discord:${msg.author.id}` });
      requester.set(runId, msg.author.id);
      let steps = 0;
      let lastEdit = 0;
      manager.subscribe(runId, (e) => {
        if (e.type === "model_call") steps = Number(e.step ?? steps);
        if (e.type === "approval_requested") void askApproval(msg, runId, e);
        if (Date.now() - lastEdit > 3_000 && (e.type === "tool_call" || e.type === "model_call")) {
          lastEdit = Date.now();
          void status.edit(`Working on it… step ${steps}${e.type === "tool_call" ? ` (${e.name})` : ""}`);
        }
      });
      const r = await done;
      const head = r.status === "completed" ? "" : `⚠️ Not finished (${r.status}). `;
      await sendLong(status, head + (r.answer || r.reason || "No answer."));
    } catch (err) {
      await status.edit(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  async function askApproval(msg: Message, runId: string, e: Record<string, unknown>) {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`approve:${runId}:${e.approvalId}`).setLabel("Approve").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`reject:${runId}:${e.approvalId}`).setLabel("Reject").setStyle(ButtonStyle.Danger),
    );
    const input = JSON.stringify(e.input, null, 2).slice(0, 900);
    await msg.reply({ content: `Approval needed: **${e.toolName}** — ${e.reason}\n\`\`\`json\n${input}\n\`\`\``, components: [row] });
  }

  client.on(Events.InteractionCreate, async (i) => {
    if (!i.isButton()) return;
    const [action, runId, approvalId] = i.customId.split(":");
    if (!runId || !approvalId || (action !== "approve" && action !== "reject")) return;
    const roles = i.member && "cache" in (i.member.roles as any) ? (i.member.roles as any).cache : undefined;
    const allowed = opts.approverRoleId ? Boolean(roles?.has(opts.approverRoleId)) : requester.get(runId) === i.user.id;
    if (!allowed) {
      await i.reply({ content: "You can't approve this action.", ephemeral: true });
      return;
    }
    try {
      manager.resolveApproval(runId, approvalId, action === "approve", `by ${i.user.username}`);
      await i.update({ content: `${i.message.content}\n${action === "approve" ? "✅ Approved" : "❌ Rejected"} by ${i.user.username}`, components: [] });
    } catch {
      await i.reply({ content: "This approval is no longer pending.", ephemeral: true });
    }
  });

  void client.login(opts.token);
  return client;
}

async function sendLong(status: Message, text: string) {
  const chunks = text.match(new RegExp(`[\\s\\S]{1,${LIMIT}}`, "g")) ?? [""];
  await status.edit(chunks[0]!);
  for (const c of chunks.slice(1)) await status.reply(c);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createManagerFromEnv } = await import("../core/setup.js");
  if (!process.env.DISCORD_TOKEN) {
    console.error("Set DISCORD_TOKEN");
    process.exit(1);
  }
  startDiscordBot(await createManagerFromEnv(), {
    token: process.env.DISCORD_TOKEN,
    defaultAgent: process.env.DISCORD_AGENT,
    approverRoleId: process.env.DISCORD_APPROVER_ROLE,
  });
}
