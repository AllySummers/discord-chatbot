import { generateText } from 'ai';
import type { Env } from './env';
import { DEFAULT_MODEL, generationOptions, modelFor } from './model';
import { SITE_NAME, type SiteBackend, SiteError } from './site-backend';
import { siteBackend } from './site-serving';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const GENERATION_MS = 2 * MINUTE;
/** Longer than a build can take. After this an interrupted one can be deleted. */
const BUSY_MS = 5 * MINUTE;

export const PROMPT_LENGTH = { min: 10, max: 1500 };
export const MAX_SITE_BYTES = 100_000;
export const SITE_LIMITS = {
  userSites: 3,
  totalSites: 50,
  userDaily: 5,
  totalDaily: 30,
};

const INSTRUCTIONS = `Build one small, self-contained web page from the user's description.
Reply with only the HTML document, from <!doctype html> to </html>, without Markdown or commentary.
Put all CSS and JavaScript inline. External files, network requests, form submissions, pop-ups, alert(), confirm(), prompt(), cookies and browser storage are blocked, so don't use them. Draw images with CSS, inline SVG or data: URLs.
Keep it under 20,000 characters, readable on a phone and accessible.
Never imitate a real organisation's or person's site, or ask visitors for passwords, payment details or personal information.`;

export type SiteCommand =
  | { action: 'create'; name: string; prompt: string }
  | { action: 'delete'; name: string };

interface Site {
  name: string;
  userId: string;
  /** While a build or removal is running. Zero once it has finished. */
  busyUntil: number;
  /** When the backend removes the page by itself, if it does. */
  expiresAt?: number;
}
interface SiteRequest {
  env: Env;
  /** Shared by every server, so the limits are too. */
  kv: SyncKvStorage;
  /** Who ran the command. */
  userId: string;
}
interface SiteContext extends SiteRequest {
  backend: SiteBackend;
}
interface Attempt {
  userId: string;
  at: number;
}

const SITES_KEY = 'sites';
const ATTEMPTS_KEY = 'site-attempts';

/** Leaves out expired sites, which frees their names and their makers' places. */
const loadSites = (kv: SyncKvStorage) =>
  (kv.get<Site[]>(SITES_KEY) ?? []).filter(
    ({ expiresAt }) => !expiresAt || expiresAt > Date.now(),
  );

/** Replaces a site's record, or removes it if there is no new one. */
const saveSite = (kv: SyncKvStorage, name: string, site?: Site) =>
  kv.put(SITES_KEY, [
    ...loadSites(kv).filter((other) => other.name !== name),
    ...(site ? [site] : []),
  ]);

/** Checks every limit and claims the name, before anything is paid for. */
const reserve = (kv: SyncKvStorage, name: string, userId: string): Site => {
  const now = Date.now();
  const sites = loadSites(kv);
  if (sites.some((site) => site.name === name)) {
    throw new SiteError(`The name \`${name}\` is taken.`);
  }
  if (
    sites.filter((site) => site.userId === userId).length >=
    SITE_LIMITS.userSites
  ) {
    throw new SiteError(
      `You already have ${SITE_LIMITS.userSites} sites. Delete one with \`/site delete\` first.`,
    );
  }
  if (sites.length >= SITE_LIMITS.totalSites) {
    throw new SiteError('There are too many sites. One must be deleted first.');
  }
  const attempts = (kv.get<Attempt[]>(ATTEMPTS_KEY) ?? []).filter(
    ({ at }) => at > now - DAY,
  );
  const own = attempts.filter((attempt) => attempt.userId === userId);
  if (own.some(({ at }) => at > now - MINUTE)) {
    throw new SiteError('Wait a minute before making another site.');
  }
  if (
    own.length >= SITE_LIMITS.userDaily ||
    attempts.length >= SITE_LIMITS.totalDaily
  ) {
    throw new SiteError('The daily limit for new sites has been reached.');
  }
  kv.put(ATTEMPTS_KEY, [...attempts, { userId, at: now }]);
  const site = { name, userId, busyUntil: now + BUSY_MS };
  saveSite(kv, name, site);
  return site;
};

/** Checks that the model returned one complete page of a reasonable size. */
export const parseSite = (text: string) => {
  const html = text
    .trim()
    .replace(/^```(?:html)?\s*/i, '')
    .replace(/\s*```$/, '');
  if (!/^<!doctype html>/i.test(html) || !/<\/html>$/i.test(html)) {
    throw new SiteError('The model did not return a complete page. Try again.');
  }
  if (new TextEncoder().encode(html).byteLength > MAX_SITE_BYTES) {
    throw new SiteError(
      'The page came out too large. Ask for something simpler.',
    );
  }
  return html;
};

const generateSite = async (env: Env, prompt: string) => {
  const { text } = await generateText({
    ...generationOptions(DEFAULT_MODEL, 'reply'),
    model: modelFor(env, DEFAULT_MODEL),
    system: INSTRUCTIONS,
    prompt,
    maxRetries: 0,
    timeout: GENERATION_MS,
  }).catch((error: unknown) => {
    // The full error holds the prompt.
    console.error('sites: generation failed', {
      reason: error instanceof Error ? error.name : undefined,
    });
    throw new SiteError('The model could not make the page. Try again later.');
  });
  return parseSite(text);
};

const publish = async (
  { backend, kv }: SiteContext,
  site: Site,
  html: string,
) => {
  const { name, userId } = site;
  /** Counted from after the upload, so the record outlives the page. */
  const finish = () => {
    const expiresAt = backend.lifetimeMs && Date.now() + backend.lifetimeMs;
    saveSite(kv, name, { ...site, busyUntil: 0, expiresAt });
    return expiresAt;
  };
  try {
    await backend.publish({ name, userId, html });
    return finish();
  } catch (error) {
    console.error('sites: upload failed', { reason: String(error) });
    // A timed-out upload may still have gone through.
    try {
      await backend.remove(name);
    } catch {
      finish();
      throw new SiteError(
        `Publishing failed, and part of the site may remain. Remove it with \`/site delete\` before trying \`${name}\` again.`,
      );
    }
    saveSite(kv, name);
    throw new SiteError('Publishing the site failed. Try again later.');
  }
};

const createSite = async (
  context: SiteContext,
  { name, prompt }: { name: string; prompt: string },
) => {
  const { env, kv, userId } = context;
  const description = prompt.trim();
  if (
    description.length < PROMPT_LENGTH.min ||
    description.length > PROMPT_LENGTH.max
  ) {
    throw new SiteError(
      `Describe the site in ${PROMPT_LENGTH.min} to ${PROMPT_LENGTH.max} characters.`,
    );
  }
  const site = reserve(kv, name, userId);
  let html: string;
  try {
    html = await generateSite(env, description);
  } catch (error) {
    saveSite(kv, name);
    throw error;
  }
  const expiresAt = await publish(context, site, html);
  const expiry = expiresAt
    ? ` It expires on <t:${Math.floor(expiresAt / 1000)}:D>.`
    : '';
  return `Your site is ready: ${env.SITES_ORIGIN}/sites/${name}\nAnyone with the link can open it.${expiry}`;
};

const deleteSite = async (
  { env, backend, kv, userId }: SiteContext,
  name: string,
) => {
  const site = loadSites(kv).find((other) => other.name === name);
  if (!site) {
    throw new SiteError(`There is no site called \`${name}\`.`);
  }
  if (site.userId !== userId && userId !== env.DISCORD_OWNER_ID) {
    throw new SiteError('Only the person who made a site can delete it.');
  }
  if (site.busyUntil > Date.now()) {
    throw new SiteError('That site is busy. Try again in a few minutes.');
  }
  saveSite(kv, name, { ...site, busyUntil: Date.now() + BUSY_MS });
  try {
    await backend.remove(name);
  } catch (error) {
    console.error('sites: removal failed', { reason: String(error) });
    saveSite(kv, name, { ...site, busyUntil: 0 });
    throw new SiteError('Deleting the site failed. Try again later.');
  }
  saveSite(kv, name);
  return `Deleted \`${name}\`.`;
};

/** Runs `/site` and returns the answer to show in Discord. */
export const runSiteCommand = async (
  request: SiteRequest,
  command: SiteCommand,
): Promise<string> => {
  try {
    if (!SITE_NAME.test(command.name)) {
      throw new SiteError(
        "Site names have 3 to 32 lowercase letters, digits or hyphens. They start with a letter and don't end with a hyphen.",
      );
    }
    const backend = siteBackend(request.env);
    if (!backend) {
      throw new SiteError('Sites are turned off.');
    }
    const context = { ...request, backend };
    return await (command.action === 'create'
      ? createSite(context, command)
      : deleteSite(context, command.name));
  } catch (error) {
    if (error instanceof SiteError) {
      return error.message;
    }
    throw error;
  }
};
