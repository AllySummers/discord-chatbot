import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMessage,
  discord,
  triggerTypingIndicator,
} from '@discordkit/client';
import { GatewayConnection } from '@discordkit/gateway';
import { configureDiscord } from '../src/discordkit-rest';

class Socket {
  public static instances: Socket[] = [];
  public readyState = 1;
  public sent: unknown[] = [];
  private listeners = new Map<
    string,
    (event: { data?: string; code?: number }) => void
  >();
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  public addEventListener(
    type: string,
    listener: (event: { data?: string; code?: number }) => void,
  ) {
    this.listeners.set(type, listener);
  }
  public send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  public close(code = 1000) {
    this.listeners.get('close')?.({ code });
  }
  public receive(value: unknown) {
    this.listeners.get('message')?.({ data: JSON.stringify(value) });
  }
}

describe('Discordkit integration', () => {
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
    first.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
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
    second.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(second.sent).toContainEqual({
      op: 6,
      d: { token: 'test', session_id: 'session', seq: 2 },
    });
    connection.close();
  });

  it('sends a message body with suppressed mentions and nonce fields', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: '123' }));
    vi.stubGlobal('fetch', fetchMock);
    discord.setToken('Bot test');
    const body = {
      content: 'hello',
      allowedMentions: { parse: [], repliedUser: false },
      nonce: 'abc',
      enforceNonce: true,
    };
    await createMessage({ channel: '123456789012345678', body });
    const [, request] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(request?.body as string)).toEqual({
      content: 'hello',
      allowed_mentions: { parse: [], replied_user: false },
      nonce: 'abc',
      enforce_nonce: true,
    });
    expect(request?.headers).toHaveProperty('Authorization', 'Bot test');
    expect(request?.headers).toHaveProperty(
      'User-Agent',
      expect.stringMatching(/^DiscordBot/),
    );
  });

  it('keeps the shared REST session bound to its first bot token', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    configureDiscord('first');
    expect(() => configureDiscord('second')).toThrow('different Discord token');
    await triggerTypingIndicator({ channel: '123456789012345678' });
    await triggerTypingIndicator({ channel: '123456789012345678' });
    expect(
      fetchMock.mock.calls.map(
        ([, request]) =>
          (request?.headers as Record<string, string> | undefined)
            ?.Authorization,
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
    socket.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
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
});
