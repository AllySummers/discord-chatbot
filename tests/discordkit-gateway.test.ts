import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordkitGateway } from '../src/discordkit-gateway';
import type { Env } from '../src/env';

const guild = '100000000000000001';
const channel = '100000000000000002';
const bot = '100000000000000003';
const user = '100000000000000004';

class MockSocket {
  public static sockets: MockSocket[] = [];
  public readyState = 1;
  public sent: unknown[] = [];
  public handlers = new Map<
    string,
    (event: { data?: string; code?: number }) => void
  >();
  constructor(public url: string) {
    MockSocket.sockets.push(this);
  }
  public addEventListener(
    type: string,
    handler: (event: { data?: string; code?: number }) => void,
  ): void {
    this.handlers.set(type, handler);
  }
  public send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  public close(code = 1000): void {
    this.handlers.get('close')?.({ code });
  }
  public receive(value: unknown): void {
    this.handlers.get('message')?.({ data: JSON.stringify(value) });
  }
}

const setup = (remaining = 1) => {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const work: Array<Promise<unknown>> = [];
  const storage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
    setAlarm: async (time: number) => {
      alarm = time;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
  const accept = vi
    .fn<(message: unknown) => Promise<void>>()
    .mockResolvedValue(undefined);
  const openModal = vi.fn().mockResolvedValue(undefined);
  const modalSubmission = vi.fn().mockResolvedValue(undefined);
  const getConversation = vi.fn(() => ({
    receiveGatewayMessage: accept,
    openModal,
    modalSubmission,
  }));
  const env = {
    DISCORD_BOT_TOKEN: 'token',
    DISCORD_GUILD_ID: guild,
    DISCORD_APPLICATION_ID: bot,
    CONVERSATIONS: { getByName: getConversation },
  } as unknown as Env;
  const context = {
    storage,
    waitUntil: (promise: Promise<unknown>) => {
      work.push(promise);
    },
  } as unknown as DurableObjectState;
  vi.stubGlobal('WebSocket', MockSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        url: 'wss://gateway.discord.gg',
        session_start_limit: { remaining, reset_after: 120_000 },
      }),
    ),
  );
  return {
    gateway: new DiscordkitGateway(context, env),
    context,
    env,
    values,
    work,
    accept,
    getConversation,
    openModal,
    modalSubmission,
    alarm: () => alarm,
  };
};

describe('Discordkit Gateway object', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    MockSocket.sockets = [];
  });

  it('hands an eligible event directly to its conversation and stops persistently', async () => {
    const { gateway, work, accept, values, alarm } = setup();
    await gateway.start();
    const socket = MockSocket.sockets[0]!;
    socket.receive({
      op: 0,
      s: 1,
      t: 'MESSAGE_CREATE',
      d: {
        id: '100000000000000005',
        guild_id: guild,
        channel_id: channel,
        type: 0,
        author: { id: user },
        content: 'hello',
      },
    });
    await Promise.all(work);
    expect(accept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        guildId: guild,
        channelId: channel,
        text: 'hello',
      }),
    );
    await gateway.stop();
    expect(values.get('enabled')).toBe(false);
    expect(alarm()).toBeNull();
    await gateway.alarm();
    expect(MockSocket.sockets).toHaveLength(1);
  });

  it('acknowledges component clicks and forwards them to the channel conversation', async () => {
    const { gateway, work, accept } = setup();
    await gateway.start();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    MockSocket.sockets[0]!.receive({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        id: '100000000000000006',
        token: 'interaction-token',
        application_id: bot,
        type: 3,
        guild_id: guild,
        channel_id: channel,
        member: { user: { id: user, username: 'friend' } },
        message: {
          id: '100000000000000005',
          author: { id: bot },
          content: 'Pick a game',
        },
        data: { custom_id: 'cma:game', component_type: 3, values: ['chess'] },
      },
    });
    await Promise.all(work);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining(
        '/interactions/100000000000000006/interaction-token/callback',
      ),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ type: 6 }),
      }),
    );
    expect(accept).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '100000000000000006',
        interactionMessageId: '100000000000000005',
        explicit: true,
        text: expect.stringContaining('chess'),
      }),
    );
    await gateway.stop();
  });

  it('opens a stored modal immediately and routes its submission', async () => {
    const { gateway, work, accept, openModal, modalSubmission } = setup();
    const source = '100000000000000005';
    const key = '12345678-1234-1234-1234-123456789abc';
    const submitted = 'abcdefab-1234-1234-1234-123456789abc';
    openModal.mockResolvedValue({
      custom_id: `cma:s:${submitted}`,
      title: 'Form',
      components: [
        {
          type: 18,
          label: 'Name',
          component: { type: 4, custom_id: 'name', style: 1 },
        },
      ],
    });
    modalSubmission.mockResolvedValue({
      sourceMessageId: source,
      action: 'form',
    });
    await gateway.start();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    MockSocket.sockets[0]!.receive({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        id: '100000000000000006',
        token: 'click-token',
        application_id: bot,
        type: 3,
        guild_id: guild,
        channel_id: channel,
        member: { user: { id: user, username: 'friend' } },
        message: { id: source, author: { id: bot }, content: 'Form' },
        data: { custom_id: `cma:m:${key}`, component_type: 2 },
      },
    });
    await Promise.all(work);
    expect(openModal).toHaveBeenCalledWith(key, user, source);
    expect(accept).not.toHaveBeenCalled();
    const callback = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));
    expect(callback).toMatchObject({
      type: 9,
      data: { custom_id: `cma:s:${submitted}`, title: 'Form' },
    });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    MockSocket.sockets[0]!.receive({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        id: '100000000000000007',
        token: 'submit-token',
        application_id: bot,
        type: 5,
        guild_id: guild,
        channel_id: channel,
        member: { user: { id: user, username: 'friend' } },
        data: {
          custom_id: `cma:s:${submitted}`,
          components: [
            {
              type: 18,
              component: { type: 4, custom_id: 'name', value: 'Ally' },
            },
          ],
        },
      },
    });
    await Promise.all(work);
    expect(modalSubmission).toHaveBeenCalledWith(submitted, user);
    expect(accept).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionMessageId: source,
        text: expect.stringContaining('Ally'),
      }),
    );
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({
      type: 6,
    });
    await gateway.stop();
  });

  it('routes an addressed thread message to the thread conversation', async () => {
    const { gateway, work, accept, getConversation } = setup();
    const thread = '100000000000000009';
    await gateway.start();
    MockSocket.sockets[0]!.receive({
      op: 0,
      s: 1,
      t: 'MESSAGE_CREATE',
      d: {
        id: '100000000000000005',
        guild_id: guild,
        channel_id: thread,
        type: 0,
        author: { id: user },
        content: `<@${bot}> help`,
        mentions: [{ id: bot }],
      },
    });
    await Promise.all(work);
    expect(getConversation).toHaveBeenCalledExactlyOnceWith(
      `${guild}:${thread}`,
    );
    expect(accept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelId: thread, explicit: true }),
    );
    await gateway.stop();
  });

  it('restores a stored Gateway session after an object restart', async () => {
    const { gateway, context, env, work, values } = setup();
    await gateway.start();
    const socket = MockSocket.sockets[0]!;
    socket.receive({
      op: 0,
      s: 4,
      t: 'READY',
      d: { session_id: 'saved', resume_gateway_url: 'wss://gateway.example' },
    });
    await Promise.all(work);
    expect(values.get('session')).toEqual({
      sessionId: 'saved',
      sequence: 4,
      resumeUrl: 'wss://gateway.example',
    });
    const recovered = new DiscordkitGateway(context, env);
    await recovered.alarm();
    const next = MockSocket.sockets[1]!;
    next.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(next.sent).toContainEqual({
      op: 6,
      d: { token: 'token', session_id: 'saved', seq: 4 },
    });
    await recovered.stop();
    await gateway.stop();
  });

  it('stops on fatal close and allows an explicit restart', async () => {
    const { gateway, values, work, alarm } = setup();
    await gateway.start();
    MockSocket.sockets[0]!.close(4004);
    await Promise.all(work);
    expect(values.get('enabled')).toBe(false);
    expect(alarm()).toBeNull();
    await gateway.start();
    expect(MockSocket.sockets).toHaveLength(2);
    await gateway.stop();
  });

  it('does not identify again when a reconnect exhausts its budget', async () => {
    vi.useFakeTimers();
    const { gateway, work, alarm } = setup(1);
    await gateway.start();
    const first = MockSocket.sockets[0]!;
    first.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(first.sent).toContainEqual(expect.objectContaining({ op: 2 }));
    first.receive({
      op: 0,
      s: 1,
      t: 'READY',
      d: { session_id: 'session', resume_gateway_url: 'wss://gateway.example' },
    });
    first.receive({ op: 9, d: false });
    await vi.advanceTimersByTimeAsync(1000);
    const next = MockSocket.sockets[1]!;
    next.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    await Promise.all(work);
    expect(next.sent).not.toContainEqual(expect.objectContaining({ op: 2 }));
    expect(alarm()).toBeGreaterThan(Date.now() + 60_000);
    await gateway.stop();
  });

  it('recovers an enabled object after restart and honors the identify budget', async () => {
    const { gateway, context, env, alarm } = setup();
    await gateway.start();
    const recovered = new DiscordkitGateway(context, env);
    await recovered.alarm();
    expect(MockSocket.sockets).toHaveLength(2);
    await recovered.stop();
    await gateway.stop();
    vi.unstubAllGlobals();
    MockSocket.sockets = [];
    const limited = setup(0);
    await limited.gateway.start();
    expect(MockSocket.sockets).toHaveLength(0);
    expect(limited.alarm()).toBeGreaterThan(Date.now() + 60_000);
    expect(alarm()).toBeNull();
  });
});
