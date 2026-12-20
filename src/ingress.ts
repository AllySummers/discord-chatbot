import { DurableObject } from 'cloudflare:workers';
import {
  ChannelType,
  Routes,
  type RESTGetAPIChannelResult,
} from 'discord-api-types/v10';
import { createDiscordRest, describeDiscordRestError } from './discord-rest';
import { DiscordToolError, runDiscordTool } from './discord-tools';
import type { Env } from './env';
import { parseGatewayMessage, channelIds } from './policy';

export class IngressAgent extends DurableObject<Env> {
  private rest = createDiscordRest(this.env.DISCORD_BOT_TOKEN);

  public async receive(event: unknown): Promise<number> {
    const message = parseGatewayMessage(event, this.env);
    if (!message) {
      console.info('discord: skipped gateway event', {
        reason: 'event policy',
      });
      return 204;
    }
    this.rest.setToken(this.env.DISCORD_BOT_TOKEN);
    const channel = (await this.rest.get(
      Routes.channel(message.channelId),
    )) as RESTGetAPIChannelResult;
    if (
      channel.id !== message.channelId ||
      channel.type !== ChannelType.GuildText ||
      channel.guild_id !== message.guildId ||
      channel.nsfw === true
    ) {
      console.info('discord: skipped gateway event', {
        reason: 'channel metadata',
      });
      return 204;
    }
    await this.env.CONVERSATIONS.getByName(
      `${message.guildId}:${message.channelId}`,
    ).accept(message);
    return 204;
  }

  public async runDiscordTool({
    channelId,
    messageId,
    name,
    input,
    callId,
  }: {
    channelId: string;
    messageId: string;
    name: string;
    input: unknown;
    callId: string;
  }): Promise<{ content: string; isError: boolean }> {
    if (!channelIds(this.env.DISCORD_CHANNEL_IDS).includes(channelId)) {
      return {
        content: 'The conversation channel is no longer allowed.',
        isError: true,
      };
    }
    try {
      this.rest.setToken(this.env.DISCORD_BOT_TOKEN);
      const value = await runDiscordTool(
        this.rest,
        {
          guildId: this.env.DISCORD_GUILD_ID,
          botId: this.env.DISCORD_APPLICATION_ID,
          currentChannel: channelId,
          triggeringMessage: messageId,
          callId,
        },
        name,
        input,
      );
      return { content: JSON.stringify(value), isError: false };
    } catch (error) {
      const content =
        error instanceof DiscordToolError
          ? error.message
          : describeDiscordRestError(error);
      return {
        content: content ?? 'Discord tool failed. Its outcome may be unknown.',
        isError: true,
      };
    }
  }
}
