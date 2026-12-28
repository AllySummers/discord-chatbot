import type { Env } from './env';
import { SITE_NAME, type SiteBackend } from './site-backend';

const TIMEOUT_MS = 15_000;
/** For each visit. The site's Worker only returns a string. */
const LIMITS = { cpuMs: 10, subRequests: 1 };

/** The model writes only the HTML, which stays a string here and never runs. */
const siteWorker = (html: string) => `export default {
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
const uploadSite = async (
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

const removeSite = async (env: Env, name: string) => {
  const response = await request(env, name, { method: 'DELETE' });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Cloudflare rejected the removal (${response.status}).`);
  }
};

/** Runs a site's Worker, passing on nothing about the visitor. */
const runSite = async (sites: DispatchNamespace, name: string) => {
  try {
    const response = await sites
      .get(name, {}, { limits: LIMITS })
      .fetch('https://site.invalid/');
    if (!response.ok) {
      throw new Error(`The site answered ${response.status}.`);
    }
    // Only the body, so a site can't set cookies or loosen our headers.
    return response.body;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('Worker not found')
    ) {
      return null;
    }
    throw error;
  }
};

/** Keeps each page as a Worker. Needs the paid Workers for Platforms plan. */
export const platformBackend = (
  env: Env,
  sites: DispatchNamespace,
): SiteBackend => ({
  publish: (site) => uploadSite(env, site),
  remove: (name) => removeSite(env, name),
  open: (name) => runSite(sites, name),
});
