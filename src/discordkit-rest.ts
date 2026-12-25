import { discord } from '@discordkit/client';

export class DiscordToolError extends Error {
  public override name = 'DiscordToolError';
}

/** Discordkit shares its REST session across the isolate. */
export const configureDiscord = (token: string) => {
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
  discord.maxRetries = 0;
};
