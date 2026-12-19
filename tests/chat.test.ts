import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngressAgent } from '../src/chat';
import type { Env } from '../src/env';

const mocks = vi.hoisted(() => ({
  webhook: vi.fn(
    async (_request: Request) => new Response(null, { status: 200 }),
  ),
  logger: undefined as undefined | { error: (...args: unknown[]) => void },
}));

vi.mock(import('agents'), () => ({
  Agent: class {
    public env: unknown;
    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));
vi.mock(import('agents/chat-sdk'), () => ({ createChatSdkState: () => ({}) }));
vi.mock(import('@chat-adapter/discord'), () => ({
  createDiscordAdapter: () => ({}),
}));
vi.mock(import('chat'), () => ({
  ConsoleLogger: class {},
  Chat: class {
    constructor(config: { logger: { error: (...args: unknown[]) => void } }) {
      mocks.logger = config.logger;
    }
    public webhooks = { discord: mocks.webhook };
    public onNewMessage = () => {
      /* empty */
    };
    public onNewMention = () => {
      /* empty */
    };
    public onSubscribedMessage = () => {
      /* empty */
    };
  },
}));

const env = {
  DISCORD_BOT_TOKEN: 'bot-token',
  DISCORD_APPLICATION_ID: 'app',
  DISCORD_GUILD_ID: 'guild',
  DISCORD_CHANNEL_IDS: 'channel',
} as Env;
const event = {
  type: 'GATEWAY_MESSAGE_CREATE',
  timestamp: 1,
  data: {
    id: 'message',
    guild_id: 'guild',
    channel_id: 'channel',
    author: { id: 'user' },
    mentions: [{ id: 'app' }, { id: 'other' }],
  },
};

describe('private ingress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mocks.webhook.mockReset();
    mocks.webhook.mockImplementation(
      async () => new Response(null, { status: 200 }),
    );
    mocks.logger = undefined;
  });

  it('checks authoritative channel metadata before dispatching with an internal bot token', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ id: 'channel', guild_id: 'guild', type: 0 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    await expect(ingress.receive(event)).resolves.toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = mocks.webhook.mock.calls[0]?.[0] as Request;
    expect(request.headers.get('x-discord-gateway-token')).toBe('bot-token');
    await expect(request.json()).resolves.toEqual({
      ...event,
      data: { ...event.data, mentions: [{ id: 'other' }] },
    });
  });

  it('ignores messages that do not mention the bot', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ id: 'channel', guild_id: 'guild', type: 0 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    await expect(
      ingress.receive({
        ...event,
        data: { ...event.data, mentions: [{ id: 'other' }] },
      }),
    ).resolves.toBe(204);
    await expect(
      ingress.receive({
        ...event,
        data: { ...event.data, mentions: undefined },
      }),
    ).resolves.toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.webhook).not.toHaveBeenCalled();
  });

  it('surfaces SDK errors even if the adapter returns success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ id: 'channel', guild_id: 'guild', type: 0 }),
      ),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {
      /* empty */
    });
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    mocks.webhook.mockImplementation(async () => {
      mocks.logger?.error('sensitive message content');
      return new Response(null, { status: 200 });
    });
    await expect(ingress.receive(event)).resolves.toBe(503);
    expect(JSON.stringify(log.mock.calls)).not.toContain(
      'sensitive message content',
    );
  });

  it('ignores other guilds, bots and threads before handing anything to the SDK', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ id: 'channel', guild_id: 'guild', type: 11 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    await expect(
      ingress.receive({
        ...event,
        data: { ...event.data, guild_id: 'elsewhere' },
      }),
    ).resolves.toBe(204);
    await expect(
      ingress.receive({
        ...event,
        data: { ...event.data, author: { id: 'bot', bot: true } },
      }),
    ).resolves.toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(ingress.receive(event)).resolves.toBe(204);
    expect(mocks.webhook).not.toHaveBeenCalled();
  });
});
