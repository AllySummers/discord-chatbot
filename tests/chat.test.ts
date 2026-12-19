import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngressAgent } from '../src/chat';
import type { Env } from '../src/env';

const mocks = vi.hoisted(() => ({
  webhook: vi.fn(
    async (_request: Request) => new Response(null, { status: 200 }),
  ),
  logger: undefined as undefined | { error: (...args: unknown[]) => void },
}));

// These runtime doubles deliberately do not implement the full SDK types.
/* oxlint-disable vitest/prefer-import-in-mock */
vi.mock('agents', () => ({
  Agent: class {
    public env: unknown;
    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));
vi.mock('agents/chat-sdk', () => ({ createChatSdkState: () => ({}) }));
vi.mock('chat', () => ({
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
/* oxlint-enable vitest/prefer-import-in-mock */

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

  it('sends a channel typing event and an inline reply without pinging the author', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ id: 'reply' }));
    vi.stubGlobal('fetch', fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    await ingress.startTyping('discord:guild:channel');
    await ingress.postReply('discord:guild:channel', 'message', 'Answer');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [[typingUrl, typingInit], [replyUrl, replyInit]] = fetchMock.mock.calls;
    expect(typingUrl).toBe('https://discord.com/api/v10/channels/channel/typing');
    expect(typingInit?.method).toBe('POST');
    expect(replyUrl).toBe('https://discord.com/api/v10/channels/channel/messages');
    expect(replyInit?.method).toBe('POST');
    expect(new Headers(replyInit?.headers).get('Authorization')).toBe(
      'Bot bot-token',
    );
    expect(JSON.parse(String(replyInit?.body))).toEqual({
      content: 'Answer',
      message_reference: {
        type: 0,
        message_id: 'message',
        fail_if_not_exists: false,
      },
      allowed_mentions: { parse: [], replied_user: false },
    });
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

  it('reports Discord permission denials without forwarding the raw message', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json(
        { code: 50_001, message: 'Private response detail' },
        { status: 403 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const channel = '100000000000000001';
    const ingress = new IngressAgent({} as DurableObjectState, {
      ...env,
      DISCORD_GUILD_ID: '100000000000000003',
    });
    ingress.onStart();
    await expect(
      ingress.runDiscordTool(
        `discord:100000000000000003:${channel}`,
        '100000000000000002',
        'discord_get_channel',
        {},
      ),
    ).resolves.toEqual({
      content:
        'Discord denied the bot access to this resource (HTTP 403, Discord code 50001).',
      isError: true,
    });
  });

  it('blocks Discord redirects with a Worker-compatible fetch option', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.redirect('https://example.invalid/never-follow'),
    );
    vi.stubGlobal('fetch', fetchMock);
    const guild = '100000000000000001';
    const channel = '100000000000000002';
    const ingress = new IngressAgent({} as DurableObjectState, {
      ...env,
      DISCORD_GUILD_ID: guild,
    });
    ingress.onStart();
    await expect(
      ingress.runDiscordTool(
        `discord:${guild}:${channel}`,
        '100000000000000003',
        'discord_get_channel',
        {},
      ),
    ).resolves.toEqual({
      content: 'Discord rejected the request (HTTP 302).',
      isError: true,
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${channel}`,
      expect.objectContaining({ redirect: 'manual' }),
    );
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
