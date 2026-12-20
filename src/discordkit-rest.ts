import {
  ChannelType,
  discord,
  getChannel,
  getGuildRoles,
  triggerTypingIndicator,
} from '@discordkit/client';
import { OverwriteType, PermissionFlagsBits } from 'discord-api-types/v10';

const hasPermission = (permissions: string, bit: bigint) =>
  (BigInt(permissions) / bit) % 2n === 1n;

export class DiscordToolError extends Error {
  public override name = 'DiscordToolError';
}

/**
 * Discordkit's REST session is shared by the isolate, so its bot token cannot
 * change.
 */
export class Discord {
  public readonly typing = triggerTypingIndicator;
  private readonly getChannel = getChannel;

  public async publicChannel(guild: string, channelId: string) {
    const channel = await this.getChannel({ channel: channelId });
    if (
      channel.id !== channelId ||
      channel.type !== ChannelType.GUILD_TEXT ||
      channel.guildId !== guild ||
      channel.nsfw === true
    ) {
      throw new DiscordToolError(
        'Only public text channels in this server are supported.',
      );
    }
    const overwrites = channel.permissionOverwrites;
    if (!Array.isArray(overwrites)) {
      throw new DiscordToolError('Discord did not return channel permissions.');
    }
    const roles = await getGuildRoles({ guild });
    const everyone = roles.find((role) => role.id === guild);
    const overwrite = overwrites.find(
      (entry) => entry.id === guild && entry.type === OverwriteType.Role,
    );
    const isPublic =
      everyone &&
      [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
      ].every((bit) => {
        const granted =
          (hasPermission(everyone.permissions, bit) &&
            !hasPermission(overwrite?.deny ?? '0', bit)) ||
          hasPermission(overwrite?.allow ?? '0', bit);
        return (
          granted &&
          !overwrites.some(
            (entry) => entry !== overwrite && hasPermission(entry.deny, bit),
          )
        );
      });
    if (!isPublic) {
      throw new DiscordToolError(
        'This channel is not readable by everyone in the server.',
      );
    }
    return channel;
  }

  constructor(token: string) {
    if (!token) {
      throw new Error('Discord bot token is not configured.');
    }
    const expected = `Bot ${token}` as const;
    if (discord.ready && discord.getSession() !== expected) {
      throw new Error(
        'A different Discord token is already configured in this isolate.',
      );
    }
    if (!discord.ready) {
      discord.setToken(expected);
    }
    // Return rate-limit errors to the caller without automatically retrying writes.
    discord.maxRetries = 0;
  }
}
