import { AsyncLocalStorage } from 'node:async_hooks';
import { createDiscordAdapter, type DiscordAdapter } from '@chat-adapter/discord';
import { Agent } from 'agents';
import { createChatSdkState } from 'agents/chat-sdk';
import { Chat, type Logger, type Message, type Thread } from 'chat';
import { createDiscordRest, describeDiscordRestError } from './discord-rest';
import { DiscordToolError, runDiscordTool } from './discord-tools';
import type { Env } from './env';
import { isAllowedMessage } from './policy';

const discordChannelUrl = (channelId: string) =>
  `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}`;

/** Private RPC target: the Worker authenticates before calling this method. */
export class IngressAgent extends Agent<Env> {
  private chat!: Chat;
  private discord!: DiscordAdapter;
  private discordRest?: ReturnType<typeof createDiscordRest>;
  private errors = new AsyncLocalStorage<{ failed: boolean }>();

  public onStart() {
    const logger: Logger = {
      child: () => logger,
      debug: () => { /* empty */ },
      info: () => { /* empty */ },
      warn: () => { /* empty */ },
      error: () => {
        const context = this.errors.getStore();
        if (context) {context.failed = true;}
        console.error('discord-ingress: SDK processing error');
      },
    };
    this.discord = createDiscordAdapter({
      botToken: this.env.DISCORD_BOT_TOKEN,
      applicationId: this.env.DISCORD_APPLICATION_ID,
      // Interactions are outside this PoC. Gateway requests are authenticated internally.
      webhookVerifier: () => false,
      respondToChannelIds: [],
      respondToGlobalMentions: false,
      logger,
    });
    this.chat = new Chat({
      userName: 'discord-poc',
      logger,
      adapters: { discord: this.discord },
      state: createChatSdkState({ parent: this }),
    });
    const mention = new RegExp(`<@!?${this.env.DISCORD_APPLICATION_ID}>`, 'g');
    const reply = async (thread: Thread, message: Message) => {
      const raw = message.raw as { guild_id?: string; channel_id?: string };
      const text = message.text.replaceAll(mention, '').trim();
      if (!raw.guild_id || !raw.channel_id || !text) {return;}
      const conversation = this.env.CONVERSATIONS.getByName(
        `${raw.guild_id}:${raw.channel_id}`,
      );
      await conversation.enqueue(
        message.id,
        thread.id,
        message.author.userId,
        text,
      );
    };
    this.chat.onNewMessage(reply);
    this.chat.onNewMention(reply);
    this.chat.onSubscribedMessage(reply);
  }

  public async startTyping(threadId: string): Promise<void> {
    await this.postToChannel(threadId, 'typing');
  }

  public async runDiscordTool(
    threadId: string,
    messageId: string,
    name: string,
    input: unknown,
  ): Promise<{ content: string; isError: boolean }> {
    try {
      const { channelId } = this.discord.decodeThreadId(threadId);
      this.discordRest ??= createDiscordRest(this.env.DISCORD_BOT_TOKEN);
      // REST clears its token on a 401. Keep the Worker binding authoritative.
      this.discordRest.setToken(this.env.DISCORD_BOT_TOKEN);
      const value = await runDiscordTool(
        this.discordRest,
        {
          guildId: this.env.DISCORD_GUILD_ID,
          currentChannel: channelId,
          triggeringMessage: messageId,
        },
        name,
        input,
      );
      return { content: JSON.stringify(value), isError: false };
    } catch (error) {
      const detail =
        error instanceof DiscordToolError
          ? error.message
          : describeDiscordRestError(error);
      if (detail) {
        return { content: detail, isError: true };
      }
      console.error('discord: unexpected error in tool handler', {
        type: error instanceof TypeError ? 'TypeError' : 'unexpected',
      });
      return {
        content:
          'The Discord tool handler failed before it could return a result.',
        isError: true,
      };
    }
  }

  public async postReply(
    threadId: string,
    messageId: string,
    text: string,
  ): Promise<void> {
    // The pinned Discord adapter does not implement Chat's native reply hook.
    await this.postToChannel(
      threadId,
      'messages',
      JSON.stringify({
        content: text,
        message_reference: {
          type: 0,
          message_id: messageId,
          fail_if_not_exists: false,
        },
        allowed_mentions: { parse: [], replied_user: false },
      }),
    );
  }

  private async postToChannel(
    threadId: string,
    endpoint: 'typing' | 'messages',
    body?: string,
  ): Promise<void> {
    const { channelId } = this.discord.decodeThreadId(threadId);
    const headers = new Headers({
      Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}`,
    });
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(`${discordChannelUrl(channelId)}/${endpoint}`, {
      method: 'POST',
      headers,
      body,
      signal: endpoint === 'typing' ? AbortSignal.timeout(2000) : undefined,
    });
    if (!response.ok) {
      throw new Error(`Discord ${endpoint} request failed (${response.status})`);
    }
  }

  public async receive(event: unknown): Promise<number> {
    if (!event || typeof event !== 'object') {return 400;}
    const envelope = event as {
      type?: unknown;
      data?: unknown;
      timestamp?: unknown;
    };
    if (envelope.type !== 'GATEWAY_MESSAGE_CREATE') {return 204;}
    const allowed = this.env.DISCORD_CHANNEL_IDS.split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    if (!isAllowedMessage(envelope.data, this.env.DISCORD_GUILD_ID, allowed))
      {return 204;}
    const message = envelope.data as {
      channel_id: string;
      mentions?: Array<{ id?: unknown }>;
    };
    const botId = this.env.DISCORD_APPLICATION_ID;
    if (
      !Array.isArray(message.mentions) ||
      !message.mentions.some((user) => user?.id === botId)
    )
      {return 204;}
    // Check Discord's authoritative metadata: a thread ID must not be accepted as a text channel.
    const channelResponse = await fetch(
      discordChannelUrl(message.channel_id),
      {
        headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}` },
      },
    );
    if (!channelResponse.ok) {return 503;}
    const channel = (await channelResponse.json()) as {
      id?: string;
      guild_id?: string;
      type?: number;
    };
    if (
      channel.id !== message.channel_id ||
      channel.guild_id !== this.env.DISCORD_GUILD_ID ||
      channel.type !== 0
    )
      {return 204;}
    const request = new Request('https://internal.invalid/discord', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-discord-gateway-token': this.env.DISCORD_BOT_TOKEN,
      },
      // The adapter starts a Discord thread whenever the bot is in `mentions`; hide it so replies stay in the channel.
      body: JSON.stringify({
        ...envelope,
        data: {
          ...message,
          mentions: message.mentions.filter((user) => user?.id !== botId),
        },
      }),
    });
    const state = { failed: false };
    return this.errors.run(state, async () => {
      const response = await this.chat.webhooks.discord(request);
      return state.failed ? 503 : response.status;
    });
  }
}
