import type { SiteBackend } from './site-backend';

const DAY_SECONDS = 86_400;

const keyFor = (name: string) => `site:${name}`;

/** Keeps each page as one KV value, which KV deletes when it expires. */
export const kvBackend = (
  pages: KVNamespace,
  expiryDays: number,
): SiteBackend => {
  const expirationTtl = expiryDays * DAY_SECONDS;
  return {
    lifetimeMs: expirationTtl * 1000,
    publish: ({ name, userId, html }) =>
      pages.put(keyFor(name), html, {
        expirationTtl,
        // For whoever looks through the namespace. The bot checks its own
        // records instead, because KV can take a minute to show a change.
        metadata: {
          userId,
          createdAt: new Date().toISOString(),
          bytes: new TextEncoder().encode(html).byteLength,
        },
      }),
    remove: (name) => pages.delete(keyFor(name)),
    open: (name) => pages.get(keyFor(name), 'stream'),
  };
};
