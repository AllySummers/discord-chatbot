import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import { DiscordkitGateway } from '../src/discordkit-gateway';
import type { Env } from '../src/env';
import { DEFAULT_MODEL, loadModel, MODELS, saveModel } from '../src/model';

const guild = '100000000000000001';
const newGuild = '100000000000000009';
const bot = '100000000000000002';
const channel = '100000000000000004';
const thread = '100000000000000006';
const hiddenChannel = '100000000000000012';
const user = '100000000000000005';
const owner = '100000000000000008';

const saved = new Map<string, unknown>();
const kv = {
  get: (key: string) => saved.get(key),
  put: (key: string, value: unknown) => saved.set(key, value),
  delete: (key: string) => saved.delete(key),
  list: ({ prefix }: { prefix: string }) =>
    [...saved].filter(([key]) => key.startsWith(prefix)),
} as unknown as SyncKvStorage;
const delivered = vi.hoisted(() =>
  vi.fn<(message: { id: string }) => Promise<void>>(),
);
vi.mock(import('../src/routing'), () => ({
  conversationFor: vi.fn<() => Promise<never>>().mockResolvedValue({
    currentModel: async () => loadModel(kv),
    selectModel: async (id?: string) => {
      saveModel(kv, id);
      return loadModel(kv);
    },
    receiveGatewayMessage: delivered,
  } as never),
}));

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

const replies: Record<string, unknown> = {
  '/api/v10/users/@me': { id: bot, bot: true },
  '/api/v10/users/@me/guilds': [{ id: guild }],
  [`/api/v10/channels/${channel}`]: { id: channel, type: 0 },
  [`/api/v10/channels/${thread}`]: { id: thread, type: 11, parent_id: channel },
  '/api/v10/gateway/bot': {
    url: 'wss://gateway.example',
    session_start_limit: { remaining: 1, reset_after: 0 },
  },
};
const fetchMock = vi.fn<typeof fetch>(async (input) =>
  String(input).endsWith(`/channels/${hiddenChannel}`)
    ? Response.json({ message: 'Missing Access' }, { status: 403 })
    : Response.json(replies[new URL(String(input)).pathname] ?? {}),
);
/** The body of the request to a Discord path, once it has been made. */
const requestTo = (path: string) =>
  vi.waitFor(() => {
    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(path),
    );
    expect(call).toBeDefined();
    return JSON.parse(String(call![1]?.body));
  });

let events = 0;
const pending: Array<Promise<unknown>> = [];
/** Sends the bot an event and waits until it has been handled. */
const dispatch = async (type: string, data: object) => {
  events += 1;
  const id = String(100_000_000_000_000_000n + BigInt(events));
  const d = { id, guild_id: guild, channel_id: channel, ...data };
  receive({ data: JSON.stringify({ op: 0, s: events, t: type, d }) });
  await Promise.all(pending);
  return d.id;
};

/** Runs a command and returns the bot's answer. */
const runCommand = async (
  name: string,
  options?: unknown[],
  {
    by = user,
    ...where
  }: { by?: string; guild_id?: string; channel_id?: string } = {},
) => {
  const id = await dispatch('INTERACTION_CREATE', {
    token: 'token',
    application_id: bot,
    member: { user: { id: by } },
    type: 2,
    data: { name, options },
    ...where,
  });
  const body = await requestTo(`/interactions/${id}/token/callback`);
  expect(body.type).toBe(4);
  return body.data.content;
};
const setMode = (
  name: 'channel-mode' | 'server-mode',
  value: string,
  where?: { by?: string; guild_id?: string; channel_id?: string },
) => runCommand(name, [{ type: 3, name: 'mode', value }], where);

/** Whether the bot takes in an ordinary message and one that mentions it. */
const takesIn = async (where: object = {}) => {
  const message = { type: 0, content: 'hi', author: { id: user }, ...where };
  const plain = await dispatch('MESSAGE_CREATE', message);
  const mention = await dispatch('MESSAGE_CREATE', {
    ...message,
    mentions: [{ id: bot }],
  });
  const ids = new Set(delivered.mock.calls.map(([{ id }]) => id));
  return { plain: ids.has(plain), mention: ids.has(mention) };
};
const nothing = { plain: false, mention: false };
const mentionsOnly = { plain: false, mention: true };
const everything = { plain: true, mention: true };

const choose = (value: string) =>
  runCommand('model', [{ type: 3, name: 'model', value }]);

describe('slash commands', () => {
  beforeEach(async () => {
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('fetch', fetchMock);
    const noop = vi.fn<() => Promise<void>>();
    const storage = { get: noop, put: noop, delete: noop, setAlarm: noop, kv };
    const gateway = new DiscordkitGateway(
      {
        storage,
        waitUntil: (work: Promise<unknown>) => pending.push(work),
      } as unknown as DurableObjectState,
      {
        DISCORD_BOT_TOKEN: 'test',
        DISCORD_APPLICATION_ID: bot,
        DISCORD_GUILD_IDS: guild,
        DISCORD_OWNER_ID: owner,
      } as Env,
    );
    await gateway.start();
  });

  afterEach(() => {
    discord.clearSession();
    saved.clear();
    pending.length = 0;
    delivered.mockClear();
    fetchMock.mockClear();
    vi.unstubAllGlobals();
  });

  it('leaves changing settings to people who manage the channel or server', async () => {
    const [list, change, channelMode, serverMode] = await requestTo(
      `/applications/${bot}/guilds/${guild}/commands`,
    );
    expect(list.name).toBe('models');
    expect(list).not.toHaveProperty('default_member_permissions');
    expect(change).toMatchObject({
      name: 'model',
      default_member_permissions: '16',
    });
    expect(channelMode).toMatchObject({
      name: 'channel-mode',
      default_member_permissions: '16',
    });
    expect(serverMode).toMatchObject({
      name: 'server-mode',
      default_member_permissions: '32',
    });
    // Discord rejects a command with more choices than this.
    expect(change.options[0].choices.length).toBeLessThanOrEqual(25);
  });

  it('shows, changes and resets the model', async () => {
    const other = MODELS.find((id) => id !== DEFAULT_MODEL)!;
    const uses = (id: string) => `This conversation uses \`${id}\`.`;
    const list = await runCommand('models');
    expect(list).toContain(uses(DEFAULT_MODEL));
    expect(MODELS.filter((id) => !list.includes(`- \`${id}\``))).toEqual([]);

    await expect(choose(other)).resolves.toContain(other);
    await expect(runCommand('models')).resolves.toContain(uses(other));
    await expect(choose('default')).resolves.toContain(DEFAULT_MODEL);
    await expect(runCommand('models')).resolves.toContain(uses(DEFAULT_MODEL));
  });

  it('changes how the bot takes part in a channel and its threads', async () => {
    const inThread = { channel_id: thread };
    await expect(takesIn()).resolves.toEqual(everything);

    await setMode('channel-mode', 'mentions');
    await expect(takesIn()).resolves.toEqual(mentionsOnly);
    await expect(takesIn(inThread)).resolves.toEqual(mentionsOnly);

    await setMode('channel-mode', 'off');
    await expect(takesIn()).resolves.toEqual(nothing);
    await setMode('channel-mode', 'ambient', inThread);
    await expect(takesIn(inThread)).resolves.toEqual(everything);

    await expect(
      setMode('channel-mode', 'default', inThread),
    ).resolves.toContain('`off` (from the parent channel or server)');
    await setMode('channel-mode', 'default');
    await expect(takesIn()).resolves.toEqual(everything);
  });

  it('uses the server mode in channels without their own', async () => {
    await setMode('channel-mode', 'mentions');
    await setMode('server-mode', 'off');
    await expect(takesIn()).resolves.toEqual(mentionsOnly);
    await expect(
      takesIn({ channel_id: '100000000000000010' }),
    ).resolves.toEqual(nothing);
    await expect(runCommand('server-mode')).resolves.toContain('`off`');
  });

  it('still answers in a channel the bot cannot see', async () => {
    const hidden = { channel_id: hiddenChannel };
    await setMode('channel-mode', 'off');
    await setMode('channel-mode', 'mentions', hidden);
    await expect(setMode('channel-mode', 'default', hidden)).resolves.toContain(
      'Saved.',
    );
  });

  it('ignores clicks while off', async () => {
    const click = {
      token: 'token',
      application_id: bot,
      member: { user: { id: user } },
      type: 3,
      message: { id: '100000000000000011', author: { id: bot } },
      data: { custom_id: 'bot:vote', component_type: 2 },
    };
    await setMode('channel-mode', 'off');
    await dispatch('INTERACTION_CREATE', click);
    expect(delivered).not.toHaveBeenCalled();
    await setMode('channel-mode', 'mentions');
    await dispatch('INTERACTION_CREATE', click);
    expect(delivered).toHaveBeenCalledOnce();
  });

  it('stays off in a new server until the owner turns it on', async () => {
    const where = { guild_id: newGuild };
    await dispatch('GUILD_CREATE', { id: newGuild });
    await requestTo(`/guilds/${newGuild}/commands`);
    await expect(takesIn(where)).resolves.toEqual(nothing);

    const refusal = 'not turned on';
    await expect(setMode('server-mode', 'ambient', where)).resolves.toContain(
      refusal,
    );
    await expect(
      setMode('channel-mode', 'ambient', { ...where, by: owner }),
    ).resolves.toContain(refusal);
    await expect(runCommand('models', undefined, where)).resolves.toContain(
      refusal,
    );
    await expect(takesIn(where)).resolves.toEqual(nothing);

    await setMode('server-mode', 'mentions', { ...where, by: owner });
    await expect(takesIn(where)).resolves.toEqual(mentionsOnly);
    await setMode('server-mode', 'ambient', where);
    await expect(takesIn(where)).resolves.toEqual(everything);

    await dispatch('GUILD_DELETE', { id: newGuild, unavailable: true });
    await expect(takesIn(where)).resolves.toEqual(everything);
    // Removing the bot takes back the approval.
    await dispatch('GUILD_DELETE', { id: newGuild });
    await dispatch('GUILD_CREATE', { id: newGuild });
    await expect(takesIn(where)).resolves.toEqual(nothing);
  });
});
