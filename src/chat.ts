import { Agent } from "agents";
import { createChatSdkState } from "agents/chat-sdk";
import { createDiscordAdapter } from "@chat-adapter/discord";
import { Chat, ConsoleLogger } from "chat";
import type { Env } from "./env";
import { isAllowedMessage } from "./policy";

/** Private RPC target: the Worker authenticates before calling this method. */
export class IngressAgent extends Agent<Env> {
  private chat!: Chat;

  onStart() {
    const discord = createDiscordAdapter({
      botToken: this.env.DISCORD_BOT_TOKEN,
      applicationId: this.env.DISCORD_APPLICATION_ID,
      // Interactions are outside this PoC. Gateway requests are authenticated internally.
      webhookVerifier: () => false,
      respondToChannelIds: [],
      respondToGlobalMentions: false,
      logger: new ConsoleLogger("silent"),
    });
    this.chat = new Chat({
      userName: "discord-poc",
      logger: "silent",
      adapters: { discord },
      state: createChatSdkState({ parent: this }),
    });
    // Fixed text avoids reflecting user input or triggering Discord mentions.
    const reply = async (thread: { post: (message: string) => Promise<unknown> }) => {
      await thread.post("Message received.");
    };
    this.chat.onNewMessage(reply);
    this.chat.onNewMention(reply);
    this.chat.onSubscribedMessage(reply);
  }

  async receive(event: unknown): Promise<number> {
    if (!event || typeof event !== "object") return 400;
    const envelope = event as { type?: unknown; data?: unknown; timestamp?: unknown };
    if (envelope.type !== "GATEWAY_MESSAGE_CREATE") return 204;
    const allowed = this.env.DISCORD_CHANNEL_IDS.split(",").map((id) => id.trim()).filter(Boolean);
    if (!isAllowedMessage(envelope.data, this.env.DISCORD_GUILD_ID, allowed)) return 204;
    const message = envelope.data as { channel_id: string };
    // Check Discord's authoritative metadata: a thread ID must not be accepted as a text channel.
    const channelResponse = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(message.channel_id)}`, {
      headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}` },
    });
    if (!channelResponse.ok) return 503;
    const channel = await channelResponse.json() as { id?: string; guild_id?: string; type?: number };
    if (channel.id !== message.channel_id || channel.guild_id !== this.env.DISCORD_GUILD_ID || channel.type !== 0) return 204;
    const request = new Request("https://internal.invalid/discord", {
      method: "POST",
      headers: { "content-type": "application/json", "x-discord-gateway-token": this.env.DISCORD_BOT_TOKEN },
      body: JSON.stringify(envelope),
    });
    return (await this.chat.webhooks.discord(request)).status;
  }
}
