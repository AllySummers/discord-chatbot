import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import { DiscordkitGateway } from '../src/discordkit-gateway';
import type { Env } from '../src/env';
import { DEFAULT_MODEL, loadModel, MODELS, saveModel } from '../src/model';

const guild = '100000000000000001';
const bot = '100000000000000002';

const saved = new Map<string, unknown>();
const kv = {
  get: (key: string) => saved.get(key),
  put: (key: string, value: unknown) => saved.set(key, value),
  delete: (key: string) => saved.delete(key),
} as unknown as SyncKvStorage;
vi.mock(import('../src/routing'), () => ({
  conversationFor: vi.fn<() => Promise<never>>().mockResolvedValue({
    currentModel: async () => loadModel(kv),
    selectModel: async (id?: string) => {
      saveModel(kv, id);
      return loadModel(kv);
    },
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
  '/api/v10/gateway/bot': {
    url: 'wss://gateway.example',
    session_start_limit: { remaining: 1, reset_after: 0 },
  },
};
const fetchMock = vi.fn<typeof fetch>(async (input) =>
  Response.json(replies[new URL(String(input)).pathname] ?? {}),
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

let interactions = 0;
/** Runs a command and returns the bot's answer. */
const runCommand = async (name: string, options?: unknown[]) => {
  interactions += 1;
  const id = String(100_000_000_000_000_000n + BigInt(interactions));
  const d = {
    id,
    token: 'token',
    application_id: bot,
    guild_id: guild,
    channel_id: '100000000000000004',
    member: { user: { id: '100000000000000005' } },
    type: 2,
    data: { name, options },
  };
  receive({
    data: JSON.stringify({
      op: 0,
      s: interactions,
      t: 'INTERACTION_CREATE',
      d,
    }),
  });
  const body = await requestTo(`/interactions/${id}/token/callback`);
  expect(body.type).toBe(4);
  return body.data.content;
};
const choose = (value: string) =>
  runCommand('model', [{ type: 3, name: 'model', value }]);

describe('/model and /models', () => {
  beforeEach(async () => {
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('fetch', fetchMock);
    const noop = vi.fn<() => Promise<void>>();
    const storage = { get: noop, put: noop, delete: noop, setAlarm: noop };
    const gateway = new DiscordkitGateway(
      { storage, waitUntil: noop } as unknown as DurableObjectState,
      {
        DISCORD_BOT_TOKEN: 'test',
        DISCORD_APPLICATION_ID: bot,
        DISCORD_GUILD_IDS: guild,
      } as Env,
    );
    await gateway.start();
  });

  afterEach(() => {
    discord.clearSession();
    saved.clear();
    fetchMock.mockClear();
    vi.unstubAllGlobals();
  });

  it('lets anyone list models, but only channel managers change them', async () => {
    const [list, change] = await requestTo(
      `/applications/${bot}/guilds/${guild}/commands`,
    );
    expect(list.name).toBe('models');
    expect(list).not.toHaveProperty('default_member_permissions');
    expect(change).toMatchObject({
      name: 'model',
      default_member_permissions: '16',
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
});
