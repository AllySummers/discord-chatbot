// oxlint-disable typescript/explicit-member-accessibility, typescript/no-explicit-any, vitest/require-top-level-describe, unicorn/numeric-separators-style, vitest/require-mock-type-parameters, unicorn/prefer-response-static-json
import { afterEach, expect, it, vi } from 'vitest';
import { createMessage, discord } from '@discordkit/client';
import { GatewayConnection } from '@discordkit/gateway';
import { discordkit, getDiscordChannel } from '../src/discordkit-rest';

class Socket {
  static instances: Socket[] = [];
  readyState = 1;
  sent: unknown[] = [];
  listeners = new Map<string, (event: any) => void>();
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, listener);
  }
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  close(code = 1000) {
    this.listeners.get('close')?.({ code });
  }
  receive(value: unknown) {
    this.listeners.get('message')?.({ data: JSON.stringify(value) });
  }
}

afterEach(() => {
  discord.clearSession();
  Socket.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('identifies, dispatches messages, and resumes after a dropped connection', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const connection = new GatewayConnection({
    token: 'test',
    intents: ['GUILDS', 'GUILD_MESSAGES', 'MESSAGE_CONTENT'],
  });
  const events: unknown[] = [];
  connection.onDispatch((event) => events.push(event));
  connection.connect();
  const first = Socket.instances[0]!;
  first.receive({ op: 10, d: { heartbeat_interval: 60000 } });
  expect(first.sent).toContainEqual(expect.objectContaining({ op: 2 }));
  first.receive({
    op: 0,
    s: 1,
    t: 'READY',
    d: { session_id: 'session', resume_gateway_url: 'wss://gateway.example' },
  });
  first.receive({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: 'message' } });
  expect(events).toContainEqual({
    type: 'MESSAGE_CREATE',
    data: { id: 'message' },
  });
  first.close(4000);
  await vi.advanceTimersByTimeAsync(1000);
  const second = Socket.instances[1]!;
  second.receive({ op: 10, d: { heartbeat_interval: 60000 } });
  expect(second.sent).toContainEqual({
    op: 6,
    d: { token: 'test', session_id: 'session', seq: 2 },
  });
  connection.close();
});

it('sends a message body with suppressed mentions and nonce fields', async () => {
  const fetchMock = vi.fn(
    async () => new Response(JSON.stringify({ id: '123' }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  discord.setToken('Bot test');
  const body = {
    content: 'hello',
    allowedMentions: { parse: [], repliedUser: false },
    nonce: 'abc',
    enforceNonce: true,
  };
  await createMessage({ channel: '123456789012345678', body });
  const [, request] = fetchMock.mock.calls[0] as unknown as [
    string,
    RequestInit,
  ];
  expect(JSON.parse(request.body as string)).toEqual({
    content: 'hello',
    allowed_mentions: { parse: [], replied_user: false },
    nonce: 'abc',
    enforce_nonce: true,
  });
  expect(request.headers).toHaveProperty('Authorization', 'Bot test');
  expect(request.headers).toHaveProperty(
    'User-Agent',
    expect.stringMatching(/^DiscordBot/),
  );
});

it('keeps the shared REST session bound to its first bot token', async () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ id: '123456789012345678', guild_id: '1', type: 0 }),
    );
  vi.stubGlobal('fetch', fetchMock);
  await getDiscordChannel('first', '123456789012345678');
  expect(() => discordkit('second')).toThrow('different Discord token');
  await getDiscordChannel('first', '123456789012345678');
  expect(
    fetchMock.mock.calls.map(
      ([, request]) =>
        (request?.headers as Record<string, string> | undefined)?.Authorization,
    ),
  ).toEqual(['Bot first', 'Bot first']);
});

it('restores a saved Gateway session and clears it after a clean close', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const changes: unknown[] = [];
  const connection = new GatewayConnection({
    token: 'test',
    intents: ['GUILD_MESSAGES'],
    resumeSession: {
      sessionId: 'saved',
      sequence: 12,
      resumeUrl: 'wss://gateway.example',
    },
    onSessionChange: (state) => changes.push(state),
  });
  connection.connect();
  const socket = Socket.instances[0]!;
  expect(socket.url).toContain('gateway.example');
  socket.receive({ op: 10, d: { heartbeat_interval: 60000 } });
  expect(socket.sent).toContainEqual({
    op: 6,
    d: { token: 'test', session_id: 'saved', seq: 12 },
  });
  socket.receive({ op: 0, s: 13, t: 'RESUMED', d: {} });
  expect(changes).toContainEqual({
    sessionId: 'saved',
    sequence: 13,
    resumeUrl: 'wss://gateway.example',
  });
  connection.close();
  expect(changes.at(-1)).toBeNull();
});
