/** An error whose message is safe to show in Discord. */
export class SiteError extends Error {
  public override name = 'SiteError';
}

export const SITE_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** Where generated pages are kept. Callers check names with `SITE_NAME`. */
export interface SiteBackend {
  /** How long a page lasts before the backend removes it by itself. */
  lifetimeMs?: number;
  publish: (site: {
    name: string;
    userId: string;
    html: string;
  }) => Promise<void>;
  /** Succeeds if the page is already gone. */
  remove: (name: string) => Promise<void>;
  /** The page's HTML, or null if there is no such page. */
  open: (name: string) => Promise<string | ReadableStream | null>;
}
