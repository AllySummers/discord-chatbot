import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import type { Env } from '../src/env';
import { runSiteCommand, SITE_LIMITS } from '../src/sites';

const alice = '100000000000000005';
const bob = '100000000000000006';
const owner = '100000000000000007';
const page = '<!doctype html><html>é</html>';
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;

const model = vi.fn<() => Promise<Response>>(async () =>
  Response.json({
    type: 'message',
    id: 'msg_1',
    model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: page }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }),
);

/** A KV namespace that expires its keys. */
const pages = new Map<string, { value: string; expiresAt: number }>();
const put = vi.fn<
  (
    key: string,
    value: string,
    options: { expirationTtl: number; metadata: unknown },
  ) => Promise<void>
>(async (key, value, { expirationTtl }) => {
  pages.set(key, { value, expiresAt: Date.now() + expirationTtl * 1000 });
});
const get = vi.fn<(key: string) => Promise<string | null>>(async (key) => {
  const entry = pages.get(key);
  return entry && entry.expiresAt > Date.now() ? entry.value : null;
});
const deleteKey = vi.fn<(key: string) => Promise<void>>(async (key) => {
  pages.delete(key);
});
const getWorker = vi.fn<DispatchNamespace['get']>();
const env = {
  AI: { fetch: model },
  SITES_KV: { put, get, delete: deleteKey },
  SITES_EXPIRY_DAYS: '7',
  SITES_ORIGIN: 'https://bot.example',
  DISCORD_OWNER_ID: owner,
} as unknown as Env;

const saved = new Map<string, unknown>();
const kv = {
  get: (key: string) => saved.get(key),
  put: (key: string, value: unknown) => saved.set(key, value),
} as unknown as SyncKvStorage;
const create = (name: string, userId = alice) =>
  runSiteCommand(
    { env, kv, userId },
    { action: 'create', name, prompt: 'A page of facts about ducks' },
  );
const remove = (name: string, userId = alice) =>
  runSiteCommand({ env, kv, userId }, { action: 'delete', name });
const open = (path: string, bindings = env) => app.request(path, {}, bindings);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('sites kept in KV', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 1) });
    vi.spyOn(console, 'error').mockReturnValue();
  });

  afterEach(() => {
    saved.clear();
    pages.clear();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('stores the page with an expiry and who made it', async () => {
    const expiry = Date.UTC(2027, 0, 8) / 1000;
    await expect(create('ducks')).resolves.toBe(
      `Your site is ready: https://bot.example/sites/ducks\nAnyone with the link can open it. It expires on <t:${expiry}:D>.`,
    );
    expect(put.mock.calls).toEqual([
      [
        'site:ducks',
        page,
        {
          expirationTtl: 7 * 86_400,
          metadata: {
            userId: alice,
            createdAt: '2027-01-01T00:00:00.000Z',
            bytes: page.length + 1,
          },
        },
      ],
    ]);
  });

  it('serves the page isolated from the bot', async () => {
    await create('ducks');
    const response = await open('/sites/ducks');
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(page);
    const { 'content-security-policy': policy, ...headers } =
      Object.fromEntries(response.headers);
    expect(headers).toEqual({
      'cache-control': 'public, max-age=60',
      'content-type': 'text/html; charset=utf-8',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
    });
    const directives = policy!.split('; ');
    // Nothing else after allow-scripts: no same origin, forms or pop-ups.
    expect(directives).toContain('sandbox allow-scripts');
    expect(directives).toContain("default-src 'none'");
    expect(directives).toContain("connect-src 'none'");
    expect(directives).toContain("form-action 'none'");
  });

  it('answers 404 for an unknown site and never looks up a bad name', async () => {
    expect((await open('/sites/geese')).status).toBe(404);
    expect(get).toHaveBeenCalledOnce();
    get.mockClear();
    const statuses = await Promise.all(
      ['Bad_Name', 'ab', 'duck-', '..%2Fhealth', 'ducks%2Fmore', 'ducks/more']
        .map((name) => open(`/sites/${name}`))
        .map(async (response) => (await response).status),
    );
    expect(new Set(statuses)).toEqual(new Set([404]));
    expect(get).not.toHaveBeenCalled();
  });

  it('hides the reason when KV fails', async () => {
    get.mockRejectedValueOnce(new Error('details'));
    const response = await open('/sites/ducks');
    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toBe('This site is unavailable');
  });

  it('lets only its maker or the bot owner delete it', async () => {
    await create('ducks');
    await create('geese', bob);
    await expect(remove('ducks', bob)).resolves.toContain('Only the person');
    expect(deleteKey).not.toHaveBeenCalled();
    await expect(remove('ducks')).resolves.toBe('Deleted `ducks`.');
    await expect(remove('geese', owner)).resolves.toBe('Deleted `geese`.');
    expect((await open('/sites/ducks')).status).toBe(404);
  });

  it('frees the name when KV refuses the page', async () => {
    put.mockRejectedValueOnce(new Error('429'));
    await expect(create('ducks')).resolves.toContain('Publishing the site');
    expect(deleteKey).toHaveBeenCalledWith('site:ducks');
    later(MINUTE);
    await expect(create('ducks')).resolves.toContain('/sites/ducks');
  });

  it('enforces the site limit until sites expire', async () => {
    for (let index = 0; index < SITE_LIMITS.userSites; index++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another
      await create(`site-${index}`);
      later(MINUTE);
    }
    await expect(create('one-more')).resolves.toContain('You already have');
    later(7 * DAY);
    expect((await open('/sites/site-0')).status).toBe(404);
    await expect(remove('site-0')).resolves.toContain('There is no site');
    await expect(create('site-0')).resolves.toContain('/sites/site-0');
  });

  it('uses only the backend that was chosen', async () => {
    const both = {
      ...env,
      SITES: { get: getWorker },
      SITES_API_TOKEN: 'token',
    } as unknown as Env;
    await open('/sites/ducks', both);
    expect(get).toHaveBeenCalledOnce();
    expect(getWorker).not.toHaveBeenCalled();

    await open('/sites/ducks', { ...both, SITES_BACKEND: 'platform' });
    expect(get).toHaveBeenCalledOnce();
    expect(getWorker).toHaveBeenCalledOnce();

    // Never falls back to the other one.
    const missing = { ...env, SITES_BACKEND: 'platform' as const };
    expect((await open('/sites/ducks', missing)).status).toBe(404);
    expect(get).toHaveBeenCalledOnce();
  });
});

describe('site settings in cloudflare.config.ts', () => {
  const siteBindings = async (settings: Record<string, string>) => {
    for (const name of [
      'SITES_BACKEND',
      'SITES_KV_ID',
      'SITES_EXPIRY_DAYS',
      'SITES_NAMESPACE',
      'SITES_ACCOUNT_ID',
    ]) {
      vi.stubEnv(name, settings[name] ?? '');
    }
    vi.resetModules();
    const { default: config } = await import('../cloudflare.config');
    const { worker } = config as { worker: { env: Record<string, unknown> } };
    return Object.fromEntries(
      Object.entries(worker.env).filter(([name]) => name.startsWith('SITES')),
    );
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves sites off by default', async () => {
    await expect(siteBindings({})).resolves.toEqual({});
  });

  it('uses KV for 30 days unless told otherwise', async () => {
    const byDefault = await siteBindings({ SITES_KV_ID: 'pages' });
    expect(byDefault).toMatchObject({
      SITES_BACKEND: { value: 'kv' },
      SITES_KV: { id: 'pages' },
      SITES_EXPIRY_DAYS: { value: '30' },
    });
    expect(byDefault).not.toHaveProperty('SITES_API_TOKEN');
    await expect(
      siteBindings({ SITES_KV_ID: 'pages', SITES_EXPIRY_DAYS: '7' }),
    ).resolves.toMatchObject({ SITES_EXPIRY_DAYS: { value: '7' } });
  });

  it('uses Workers for Platforms only when asked', async () => {
    const chosen = await siteBindings({
      SITES_BACKEND: 'platform',
      SITES_KV_ID: 'pages',
      SITES_NAMESPACE: 'staging',
      SITES_ACCOUNT_ID: 'account',
    });
    expect(chosen).toMatchObject({
      SITES_BACKEND: { value: 'platform' },
      SITES: { namespace: 'staging' },
    });
    expect(chosen).not.toHaveProperty('SITES_KV');
  });

  it.each([
    [{ SITES_BACKEND: 'other' }, 'must be kv or platform'],
    [{ SITES_BACKEND: 'platform' }, 'needs SITES_NAMESPACE'],
    [{ SITES_KV_ID: 'pages', SITES_EXPIRY_DAYS: '0' }, 'from 1 to 999'],
  ])('refuses %o', async (settings, message) => {
    await expect(siteBindings(settings)).rejects.toThrow(message);
  });
});
