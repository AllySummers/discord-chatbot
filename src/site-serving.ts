import type { Env } from './env';
import { SITE_NAME, type SiteBackend } from './site-backend';
import { kvBackend } from './site-kv';
import { platformBackend } from './site-platform';

/**
 * Pages are untrusted but share this Worker's domain. `sandbox` without
 * `allow-same-origin` gives each one an origin of its own, so its scripts can't
 * act as that domain. It also blocks forms, pop-ups and dialogs. The rest stops
 * the page loading files or making requests. It can still navigate away.
 */
const CONTENT_SECURITY_POLICY = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HEADERS = {
  // Short, so a deleted page goes away soon. KV caches it for a minute too.
  'Cache-Control': 'public, max-age=60',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Content-Type': 'text/html; charset=utf-8',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

/** The backend the owner chose, or nothing while sites are off. */
export const siteBackend = (env: Env): SiteBackend | undefined => {
  if (env.SITES_BACKEND === 'platform') {
    return env.SITES && env.SITES_API_TOKEN
      ? platformBackend(env, env.SITES)
      : undefined;
  }
  return env.SITES_KV
    ? kvBackend(env.SITES_KV, Number(env.SITES_EXPIRY_DAYS))
    : undefined;
};

/** Answers a visitor. The backend learns only the site's name. */
export const serveSite = async (env: Env, name: string) => {
  const backend = siteBackend(env);
  if (!backend || !SITE_NAME.test(name)) {
    return new Response('Not found', { status: 404 });
  }
  try {
    const page = await backend.open(name);
    return page === null
      ? new Response('Not found', { status: 404 })
      : new Response(page, { headers: HEADERS });
  } catch {
    console.error('sites: a site failed to load', { name });
    return new Response('This site is unavailable', { status: 502 });
  }
};
