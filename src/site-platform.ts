import type { Env } from './env';

/** An error whose message is safe to show in Discord. */
export class SiteError extends Error {
  public override name = 'SiteError';
}

const TIMEOUT_MS = 15_000;
/** For each visit. The site's Worker only returns a string. */
const LIMITS = { cpuMs: 10, subRequests: 1 };

/**
 * `sandbox` without `allow-same-origin` gives the page an origin of its own, so
 * its scripts can't act as this Worker's domain. The rest stops it loading files,
 * making requests or submitting forms. It can still navigate away.
 */
const CONTENT_SECURITY_POLICY = [
  'sandbox allow-scripts allow-modals',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const SITE_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** The owner turns the feature on by setting `SITES_NAMESPACE`. */
export const sitesEnabled = (env: Env) => !!(env.SITES && env.SITES_API_TOKEN);

/** The model writes only the HTML, which stays a string here and never runs. */
export const siteWorker = (html: string) => `export default {
  fetch() {
    return new Response(${JSON.stringify(html)}, {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  },
};
`;

const request = async (env: Env, name: string, init: RequestInit) => {
  // The name becomes part of an authenticated URL.
  if (!SITE_NAME.test(name)) {
    throw new Error('Invalid site name.');
  }
  const path = [
    'accounts',
    env.SITES_ACCOUNT_ID,
    'workers/dispatch/namespaces',
    env.SITES_NAMESPACE,
    'scripts',
    name,
  ].join('/');
  const response = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.SITES_API_TOKEN}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await response.body?.cancel();
  return response;
};

/** Publishes a page as a Worker with no bindings in the dispatch namespace. */
export const uploadSite = async (
  env: Env,
  { name, userId, html }: { name: string; userId: string; html: string },
) => {
  const body = new FormData();
  body.append(
    'metadata',
    JSON.stringify({
      main_module: 'site.mjs',
      compatibility_date: '2026-12-16',
      bindings: [],
      tags: ['discord-site', `user-${userId}`],
    }),
  );
  body.append(
    'site.mjs',
    new File([siteWorker(html)], 'site.mjs', {
      type: 'application/javascript+module',
    }),
  );
  const response = await request(env, name, { method: 'PUT', body });
  if (!response.ok) {
    throw new Error(`Cloudflare rejected the upload (${response.status}).`);
  }
};

/** Succeeds if the site is already gone. */
export const removeSite = async (env: Env, name: string) => {
  const response = await request(env, name, { method: 'DELETE' });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Cloudflare rejected the removal (${response.status}).`);
  }
};

/** Runs a site's Worker for a visitor, passing on nothing about the visitor. */
export const serveSite = async (env: Env, name: string) => {
  if (!env.SITES || !SITE_NAME.test(name)) {
    return new Response('Not found', { status: 404 });
  }
  try {
    const response = await env.SITES.get(name, {}, { limits: LIMITS }).fetch(
      'https://site.invalid/',
    );
    if (!response.ok) {
      throw new Error(`The site answered ${response.status}.`);
    }
    // None of the site's own headers, so it can't set cookies or loosen these.
    return new Response(response.body, {
      headers: {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('Worker not found')
    ) {
      return new Response('Not found', { status: 404 });
    }
    console.error('sites: a site failed to load', { name });
    return new Response('This site is unavailable', { status: 502 });
  }
};
