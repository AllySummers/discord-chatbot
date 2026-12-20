import {
  DiscordAPIError,
  HTTPError,
  RateLimitError,
  REST,
  type ResponseLike,
} from '@discordjs/rest';
import { DiscordAPIError as DiscordkitAPIError } from '@discordkit/client';

export const createDiscordRest = (token: string): REST =>
  new REST({
    // The Worker owns the client lifetime and supplies its native fetch.
    hashSweepInterval: 0,
    handlerSweepInterval: 0,
    makeRequest: async (url, { headers, method = 'GET', signal, body }) => {
      const response = await fetch(url, {
        headers: headers as HeadersInit,
        method,
        signal,
        body: body as BodyInit | null | undefined,
        redirect: 'manual',
      });
      if (response.status >= 300 && response.status < 400) {
        throw new HTTPError(response.status, response.statusText, method, url, {
          body: undefined,
          files: undefined,
        });
      }
      // Worker and Undici stream typings differ; REST reads via the standard body methods.
      return response as ResponseLike;
    },
    rejectOnRateLimit: ({ timeToReset, retryAfter, sublimitTimeout }) =>
      Math.max(timeToReset, retryAfter, sublimitTimeout) > 2000,
    retries: 0,
    timeout: 5000,
  }).setToken(token);

export const describeDiscordRestError = (
  error: unknown,
): string | undefined => {
  if (error instanceof DiscordkitAPIError && error.status === 429) {
    return 'Discord is rate-limiting requests. Try again shortly.';
  }
  if (error instanceof DiscordkitAPIError) {
    const code =
      typeof error.code === 'number' ? `, Discord code ${error.code}` : '';
    const detail = `HTTP ${error.status}${code}`;
    return error.status === 403
      ? `Discord denied the bot access to this resource (${detail}).`
      : `Discord rejected the request (${detail}).`;
  }
  if (error instanceof RateLimitError) {
    return 'Discord is rate-limiting requests. Try again shortly.';
  }
  if (error instanceof DiscordAPIError || error instanceof HTTPError) {
    const code =
      error instanceof DiscordAPIError && typeof error.code === 'number'
        ? `, Discord code ${error.code}`
        : '';
    const detail = `HTTP ${error.status}${code}`;
    return error.status === 403
      ? `Discord denied the bot access to this resource (${detail}).`
      : `Discord rejected the request (${detail}).`;
  }
  if (error instanceof SyntaxError) {
    return 'Discord returned an unreadable response.';
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return 'The Discord request timed out.';
  }
  return undefined;
};
