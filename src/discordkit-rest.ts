import { discord, getChannel } from '@discordkit/client';

/** Discordkit shares one session per isolate. Never change its token once set. */
export const discordkit = (token: string): void => {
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
  // A 429 is returned to the caller rather than holding a Durable Object for
  // an unbounded server-provided retry delay or repeating a write implicitly.
  discord.maxRetries = 0;
};

export const getDiscordChannel = (token: string, channel: string) => {
  discordkit(token);
  return getChannel({ channel });
};
