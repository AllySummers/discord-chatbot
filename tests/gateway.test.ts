import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordGatewayDO } from '../src/gateway/durable-object';

const setup = () => {
  const data = new Map<string, unknown>();
  const storage = {
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      data.set(key, value);
    }),
    setAlarm: vi.fn(async () => { /* empty */ }),
  };
  const gateway = new DiscordGatewayDO(
    { storage } as unknown as DurableObjectState,
    {},
  );
  return { gateway, storage, data };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('gateway safeguards', () => {
  it('rejects absent or reused forwarding secrets before storing credentials', async () => {
    const { gateway, storage } = setup();
    const credentials = {
      botToken: 'token',
      webhookUrl: 'https://example.com/hook',
      webhookSecret: '',
    };
    await expect(gateway.start(credentials)).resolves.toHaveProperty('error');
    await expect(gateway.start({ ...credentials, webhookSecret: 'token' })).resolves.toHaveProperty('error');
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('requests only the Gateway intents needed for guild messages', async () => {
    const { gateway, data } = setup();
    data.set('credentials', {
      botToken: 'token',
      webhookSecret: 'separate',
      webhookUrl: 'https://example.com',
    });
    const send = vi.fn();
    const internal = gateway as unknown as {
      upstream: { send: typeof send };
      identifyOrResume: (state: object) => Promise<void>;
    };
    internal.upstream = { send };
    await internal.identifyOrResume({
      sessionId: null,
      sequence: null,
      identifyCooldownUntil: null,
      sessionStartRemaining: null,
    });
    expect(JSON.parse(send.mock.calls[0][0]).d.intents).toBe(
      (Math.trunc(1)) | (1 << 9) | (1 << 15),
    );
  });

  it('rounds fractional alarm times up and rejects invalid numbers', async () => {
    const { gateway, storage } = setup();
    const setAlarm = (
      gateway as unknown as { setAlarm: (n: number) => Promise<void> }
    ).setAlarm.bind(gateway);
    await setAlarm(1234.25);
    expect(storage.setAlarm).toHaveBeenCalledWith(1235);
    await expect(setAlarm(Infinity)).rejects.toThrow('invalid alarm timestamp');
  });

  it('retries rate limits without logging response bodies and records failed delivery', async () => {
    const { gateway, data } = setup();
    data.set('credentials', {
      botToken: 'token',
      webhookUrl: 'https://example.com',
      webhookSecret: 'separate',
    });
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('private response body', { status: 429 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('scheduler', { wait: async () => { /* empty */ } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => { /* empty */ });
    const forward = (
      gateway as unknown as {
        forwardEvent: (type: string, data: unknown) => Promise<void>;
      }
    ).forwardEvent.bind(gateway);
    await forward('MESSAGE_CREATE', { id: '123' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(data.get('forward_failures')).toBe(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain(
      'private response body',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toHaveProperty(
      'x-discord-gateway-token',
      'separate',
    );
  });

  it('does not expose network errors or resumable session details', async () => {
    const { gateway } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('private-token');
      }),
    );
    const getGatewayInfo = (
      gateway as unknown as {
        getGatewayInfo: (token: string) => Promise<unknown>;
      }
    ).getGatewayInfo.bind(gateway);
    expect(JSON.stringify(await getGatewayInfo('token'))).not.toContain(
      'private-token',
    );

    const openWebSocket = (
      gateway as unknown as { openWebSocket: (url: string) => Promise<unknown> }
    ).openWebSocket.bind(gateway);
    expect(
      JSON.stringify(await openWebSocket('wss://example.com')),
    ).not.toContain('private-token');

    const log = vi.spyOn(console, 'log').mockImplementation(() => { /* empty */ });
    const dispatch = (
      gateway as unknown as {
        handleDispatch: (payload: unknown, state: object) => Promise<void>;
      }
    ).handleDispatch.bind(gateway);
    await dispatch(
      {
        t: 'READY',
        d: {
          session_id: 'private-session',
          user: { username: 'private-name' },
        },
      },
      {},
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-session');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-name');
    expect(JSON.stringify(await gateway.status())).not.toContain(
      'private-session',
    );
  });

  it('does not forward using legacy credentials without an independent secret', async () => {
    const { gateway, data } = setup();
    data.set('credentials', {
      botToken: 'token',
      webhookUrl: 'https://example.com',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => { /* empty */ });
    await (
      gateway as unknown as {
        forwardEvent: (type: string, data: unknown) => Promise<void>;
      }
    ).forwardEvent('MESSAGE_CREATE', {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(data.get('forward_failures')).toBe(1);
  });
});
