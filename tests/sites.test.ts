import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import app from '../src/app';
import { DiscordkitGateway } from '../src/discordkit-gateway';
import type { Env } from '../src/env';
import {
  MAX_SITE_BYTES,
  PROMPT_LENGTH,
  runSiteCommand,
  SITE_LIMITS,
} from '../src/sites';

// The real one needs the Workers runtime, and /site never uses it.
vi.mock(import('../src/routing'), () => ({
  conversationFor: vi.fn<() => Promise<never>>(),
}));

const guild = '100000000000000001';
const bot = '100000000000000002';
const alice = '100000000000000005';
const bob = '100000000000000006';
const owner = '100000000000000007';
const scripts =
  'https://api.cloudflare.com/client/v4/accounts/account/workers/dispatch/namespaces/staging/scripts';
const secrets = {
  DISCORD_BOT_TOKEN: 'discord-secret',
  GATEWAY_ADMIN_SECRET: 'admin-secret',
  GITHUB_TOKEN: 'github-secret',
  SITES_API_TOKEN: 'cloudflare-secret',
};
// Holds what could end a JavaScript string early.
const page =
  '<!doctype html><html><script>const a = `\\"\\n\u2028`;</script></html>';
const prompt = 'A page of facts about ducks';

const answer = (text: string) => async () =>
  Response.json({
    type: 'message',
    id: 'msg_1',
    model: 'claude-haiku-5-5',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
const model = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const cloudflare = vi.fn<(url: string, init: RequestInit) => Response>();
const site = vi.fn<(...args: unknown[]) => Promise<Response>>();
const getSite = vi.fn<DispatchNamespace['get']>(
  () => ({ fetch: site }) as unknown as Fetcher,
);
const env = {
  ...secrets,
  SITES_BACKEND: 'platform',
  AI: { fetch: model },
  SITES: { get: getSite },
  SITES_NAMESPACE: 'staging',
  SITES_ACCOUNT_ID: 'account',
  SITES_ORIGIN: 'https://bot.example',
  DISCORD_APPLICATION_ID: bot,
  DISCORD_GUILD_IDS: guild,
  DISCORD_OWNER_ID: owner,
} as unknown as Env;

const saved = new Map<string, unknown>();
const kv = {
  get: (key: string) => saved.get(key),
  put: (key: string, value: unknown) => saved.set(key, value),
} as unknown as SyncKvStorage;
const create = (name: string, userId = alice, text = prompt) =>
  runSiteCommand({ env, kv, userId }, { action: 'create', name, prompt: text });
const remove = (name: string, userId = alice) =>
  runSiteCommand({ env, kv, userId }, { action: 'delete', name });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

const discordReplies: Record<string, unknown> = {
  '/api/v10/users/@me': { id: bot, bot: true },
  '/api/v10/gateway/bot': {
    url: 'wss://gateway.example',
    session_start_limit: { remaining: 1, reset_after: 0 },
  },
};
const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
  const url = String(input);
  return url.startsWith('https://api.cloudflare.com/')
    ? cloudflare(url, init!)
    : Response.json(discordReplies[new URL(url).pathname] ?? {});
});

describe('/site', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockReturnValue();
    model.mockImplementation(answer(page));
    cloudflare.mockReturnValue(Response.json({ success: true }));
    site.mockImplementation(async () => new Response(page));
  });

  afterEach(() => {
    saved.clear();
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('making a site', () => {
    it('uploads the page as a Worker without bindings or secrets', async () => {
      await expect(create('duck-facts')).resolves.toContain(
        'https://bot.example/sites/duck-facts',
      );

      expect(cloudflare).toHaveBeenCalledOnce();
      const [url, init] = cloudflare.mock.calls[0]!;
      expect(url).toBe(`${scripts}/duck-facts`);
      expect(init).toMatchObject({
        method: 'PUT',
        headers: { Authorization: 'Bearer cloudflare-secret' },
      });
      const form = init.body as FormData;
      const metadata = String(form.get('metadata'));
      expect(JSON.parse(metadata)).toStrictEqual({
        main_module: 'site.mjs',
        compatibility_date: '2026-12-16',
        bindings: [],
        tags: ['discord-site', `user-${alice}`],
      });
      const code = await (form.get('site.mjs') as File).text();
      const seenByModel = JSON.stringify(model.mock.calls);
      expect(
        Object.values(secrets).filter((secret) =>
          [metadata, code, seenByModel].some((text) => text.includes(secret)),
        ),
      ).toEqual([]);

      // The page can't break out of the string that holds it.
      const worker = await import(
        `data:text/javascript,${encodeURIComponent(code)}`
      );
      await expect(worker.default.fetch().text()).resolves.toBe(page);
    });

    it.each(['ab', 'Ducks', '1duck', 'duck-', '../scripts', 'a'.repeat(33)])(
      'refuses the name %s',
      async (name) => {
        await expect(create(name)).resolves.toContain('Site names have');
        await expect(remove(name)).resolves.toContain('Site names have');
        expect(model).not.toHaveBeenCalled();
        expect(cloudflare).not.toHaveBeenCalled();
      },
    );

    it.each([' '.repeat(20), 'x'.repeat(PROMPT_LENGTH.max + 1)])(
      'refuses a prompt that is too short or too long',
      async (text) => {
        await expect(create('ducks', alice, text)).resolves.toContain(
          'Describe the site in',
        );
        expect(model).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['is not a page', 'Sorry, no.', 'complete page'],
      ['was cut off', '<!doctype html><html>', 'complete page'],
      [
        'is too large',
        `<!doctype html>${'é'.repeat(MAX_SITE_BYTES / 2)}</html>`,
        'too large',
      ],
    ])('uploads nothing when the answer %s', async (_, text, message) => {
      model.mockImplementation(answer(text));
      await expect(create('ducks')).resolves.toContain(message);
      expect(cloudflare).not.toHaveBeenCalled();
    });

    it('frees the name when the model fails, without logging the prompt', async () => {
      model.mockRejectedValueOnce(new Error('down'));
      await expect(create('ducks')).resolves.toContain(
        'could not make the page',
      );
      expect(cloudflare).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        prompt,
      );
      later(MINUTE);
      await expect(create('ducks')).resolves.toContain('/sites/ducks');
    });

    it('removes what a failed upload may have left, then frees the name', async () => {
      cloudflare.mockReturnValueOnce(new Response(null, { status: 500 }));
      await expect(create('ducks')).resolves.toBe(
        'Publishing the site failed. Try again later.',
      );
      expect(cloudflare.mock.calls.map(([, init]) => init.method)).toEqual([
        'PUT',
        'DELETE',
      ]);
      later(MINUTE);
      await expect(create('ducks')).resolves.toContain('/sites/ducks');
    });

    it('keeps the name when a failed upload cannot be removed', async () => {
      cloudflare.mockReturnValue(new Response(null, { status: 500 }));
      await expect(create('ducks')).resolves.toContain('/site delete');
      later(MINUTE);
      await expect(create('ducks')).resolves.toContain('taken');
      cloudflare.mockReturnValue(new Response(null, { status: 404 }));
      await expect(remove('ducks')).resolves.toBe('Deleted `ducks`.');
    });
  });

  describe('site limits', () => {
    it('never replaces a site, even one still being built', async () => {
      const first = create('ducks');
      await expect(create('ducks', bob)).resolves.toContain('taken');
      await expect(remove('ducks')).resolves.toContain('busy');
      await expect(first).resolves.toContain('/sites/ducks');
      await expect(create('ducks', bob)).resolves.toContain('taken');
      expect(cloudflare).toHaveBeenCalledOnce();
    });

    it('allows each person one a minute and a few at a time', async () => {
      await create('site-0');
      await expect(create('site-1')).resolves.toContain('Wait a minute');
      for (let index = 1; index < SITE_LIMITS.userSites; index++) {
        later(MINUTE);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another
        await create(`site-${index}`);
      }
      later(MINUTE);
      await expect(create('one-more')).resolves.toContain('You already have');
      expect(model).toHaveBeenCalledTimes(SITE_LIMITS.userSites);
      await remove('site-0');
      await expect(create('one-more')).resolves.toContain('/sites/one-more');
    });

    it('counts failures towards the daily limit, which passes', async () => {
      model.mockImplementation(answer('no'));
      for (let index = 0; index < SITE_LIMITS.userDaily; index++) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another
        await create('ducks');
        later(MINUTE);
      }
      await expect(create('ducks')).resolves.toContain('daily limit');
      later(1440 * MINUTE);
      await expect(create('ducks')).resolves.toContain('complete page');
    });

    it('limits everyone together', async () => {
      const at = Date.now();
      const others = (length: number) =>
        Array.from({ length }, (_, index) => ({
          name: `other-${index}`,
          userId: `someone-${index}`,
          busyUntil: 0,
          at,
        }));
      saved.set('site-attempts', others(SITE_LIMITS.totalDaily));
      await expect(create('ducks')).resolves.toContain('daily limit');
      saved.set('sites', others(SITE_LIMITS.totalSites));
      await expect(create('ducks')).resolves.toContain('too many sites');
      expect(model).not.toHaveBeenCalled();
    });
  });

  describe('deleting a site', () => {
    it('lets only its maker or the bot owner delete it', async () => {
      await create('ducks');
      await create('geese', bob);
      await expect(remove('ducks', bob)).resolves.toContain('Only the person');
      await expect(remove('ducks')).resolves.toBe('Deleted `ducks`.');
      await expect(remove('geese', owner)).resolves.toBe('Deleted `geese`.');
      await expect(remove('ducks')).resolves.toContain('There is no site');
      expect(cloudflare).toHaveBeenLastCalledWith(
        `${scripts}/geese`,
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('can be tried again after Cloudflare fails', async () => {
      await create('ducks');
      cloudflare.mockReturnValueOnce(new Response(null, { status: 500 }));
      await expect(remove('ducks')).resolves.toContain(
        'Deleting the site failed',
      );
      await expect(remove('ducks')).resolves.toBe('Deleted `ducks`.');
    });
  });

  describe('opening a site', () => {
    it('runs the named Worker with limits, telling it nothing about the visitor', async () => {
      site.mockResolvedValue(
        new Response(page, {
          headers: { 'Set-Cookie': 'a=b', 'Content-Security-Policy': '' },
        }),
      );
      const response = await app.request(
        '/sites/ducks?private=1',
        { headers: { Cookie: 'session=1', Authorization: 'Bearer visitor' } },
        env,
      );
      expect(getSite).toHaveBeenCalledWith(
        'ducks',
        {},
        { limits: { cpuMs: 10, subRequests: 1 } },
      );
      expect(site.mock.calls).toEqual([['https://site.invalid/']]);
      await expect(response.text()).resolves.toBe(page);
      expect(response.headers.has('Set-Cookie')).toBe(false);
      const policy = response.headers.get('Content-Security-Policy');
      expect(policy).toContain('sandbox allow-scripts');
      expect(policy).toContain("default-src 'none'");
      expect(policy).not.toContain('allow-same-origin');
    });

    it('answers 404 for a missing site, a bad name or when sites are off', async () => {
      site.mockRejectedValue(new Error('Worker not found.'));
      const status = async (path: string, bindings = env) =>
        (await app.request(path, {}, bindings)).status;
      await expect(status('/sites/geese')).resolves.toBe(404);
      getSite.mockClear();
      await expect(status('/sites/Bad_Name')).resolves.toBe(404);
      await expect(
        status('/sites/ducks', { ...env, SITES: undefined }),
      ).resolves.toBe(404);
      expect(getSite).not.toHaveBeenCalled();
    });

    it('hides the reason when a site fails', async () => {
      site.mockRejectedValue(new Error('exceeded CPU: details'));
      const response = await app.request('/sites/ducks', {}, env);
      expect(response.status).toBe(502);
      await expect(response.text()).resolves.toBe('This site is unavailable');
    });
  });

  describe('/site in Discord', () => {
    let receive: (event: { data: string }) => void;
    class Socket {
      public readyState = 1;
      public send = vi.fn<() => void>();
      public close = vi.fn<() => void>();
      public addEventListener = vi.fn<
        (type: string, listener: typeof receive) => void
      >((type, listener) => {
        if (type === 'message') {
          receive = listener;
        }
      });
    }
    const start = async (bindings: Env) => {
      vi.stubGlobal('WebSocket', Socket);
      const noop = vi.fn<() => Promise<void>>();
      const storage = {
        get: noop,
        put: noop,
        delete: noop,
        setAlarm: noop,
        kv,
      };
      await new DiscordkitGateway(
        { storage, waitUntil: noop } as unknown as DurableObjectState,
        bindings,
      ).start();
    };
    const requestTo = (path: string) =>
      vi.waitFor(() => {
        const call = fetchMock.mock.calls.find(([url]) =>
          String(url).endsWith(path),
        );
        expect(call).toBeDefined();
        return JSON.parse(String(call![1]?.body));
      });
    const commands = `/applications/${bot}/guilds/${guild}/commands`;
    const names = async () =>
      (await requestTo(commands)).map(({ name }: { name: string }) => name);

    afterEach(() => {
      discord.clearSession();
    });

    it('answers with the link once the site is published', async () => {
      await start(env);
      await expect(names()).resolves.toContain('site');
      const id = '100000000000000009';
      const options = [
        // Discord doesn't promise an order.
        { type: 3, name: 'prompt', value: prompt },
        { type: 3, name: 'name', value: 'ducks' },
      ];
      receive({
        data: JSON.stringify({
          op: 0,
          s: 1,
          t: 'INTERACTION_CREATE',
          d: {
            id,
            token: 'token',
            application_id: bot,
            guild_id: guild,
            channel_id: '100000000000000004',
            member: { user: { id: alice } },
            type: 2,
            data: {
              name: 'site',
              options: [{ type: 1, name: 'create', options }],
            },
          },
        }),
      });
      await expect(
        requestTo(`/interactions/${id}/token/callback`),
      ).resolves.toMatchObject({ type: 5 });
      await expect(
        requestTo(`/webhooks/${bot}/token/messages/@original`),
      ).resolves.toMatchObject({
        content: expect.stringContaining('https://bot.example/sites/ducks'),
      });
    });

    it('is not offered when sites are off', async () => {
      await start({ ...env, SITES: undefined });
      await expect(names()).resolves.toEqual(['models', 'model']);
    });
  });
});
