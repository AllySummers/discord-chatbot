import {
  discord,
  getCurrentUser,
  triggerTypingIndicator,
} from '@discordkit/client';

export class DiscordToolError extends Error {
  public override name = 'DiscordToolError';
}

/**
 * Discordkit's REST session is shared by the isolate, so its bot token cannot
 * change.
 */
export class Discord {
  public readonly typing = triggerTypingIndicator;
  public readonly currentUser = getCurrentUser;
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
