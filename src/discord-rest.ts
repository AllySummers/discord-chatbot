import { DiscordAPIError } from '@discordkit/client';

export const describeDiscordRestError = (
  error: unknown,
): string | undefined => {
  if (error instanceof DiscordAPIError && error.status === 429) {
    return 'Discord is rate-limiting requests. Try again shortly.';
  }
  if (error instanceof DiscordAPIError) {
    const code =
      typeof error.code === 'number' ? `, Discord code ${error.code}` : '';
    const detail = `HTTP ${error.status}${code}`;
    return error.status === 403
      ? `Discord denied the bot access to this resource (${detail}).`
      : `Discord rejected the request (${detail}).`;
  }
  if (error instanceof SyntaxError) {
    return 'Discord returned an unreadable response.';
  }
  if (
    error instanceof Error &&
    ['AbortError', 'TimeoutError'].includes(error.name)
  ) {
    return 'The Discord request timed out.';
  }
  return undefined;
};
