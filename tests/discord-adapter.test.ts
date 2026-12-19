import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDiscordAdapter } from '@chat-adapter/discord';
import { Chat, ConsoleLogger, type StateAdapter } from 'chat';

// A test-only state adapter exercises the real Discord/Chat SDK boundary without network access.
const memoryState = (): StateAdapter => {
  const cache = new Map<string, unknown>();
  const locks = new Set<string>();
  const lists = new Map<string, unknown[]>();
  const subscriptions = new Set<string>();
  return {
    connect: async () => { /* empty */ },
    disconnect: async () => { /* empty */ },
    get: async <T>(key: string) => (cache.get(key) as T | undefined) ?? null,
    set: async (key, value) => {
      cache.set(key, value);
    },
    setIfNotExists: async (key, value) => {
      if (cache.has(key)) {return false;}
      cache.set(key, value);
      return true;
    },
    delete: async (key) => {
      cache.delete(key);
    },
    subscribe: async (id) => {
      subscriptions.add(id);
    },
    unsubscribe: async (id) => {
      subscriptions.delete(id);
    },
    isSubscribed: async (id) => subscriptions.has(id),
    acquireLock: async (id, ttl) => {
      if (locks.has(id)) {return null;}
      locks.add(id);
      return { threadId: id, token: id, expiresAt: Date.now() + ttl };
    },
    releaseLock: async (lock) => {
      locks.delete(lock.threadId);
    },
    forceReleaseLock: async (id) => {
      locks.delete(id);
    },
    extendLock: async () => true,
    appendToList: async (key, value) => {
      lists.set(key, [...(lists.get(key) ?? []), value]);
    },
    getList: async <T>(key: string) => (lists.get(key) ?? []) as T[],
    enqueue: async () => 0,
    dequeue: async () => null,
    queueDepth: async () => 0,
  };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Discord adapter Gateway boundary', () => {
  it('posts one fixed reply for a synthetic message and deduplicates a replay', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: 'reply',
        content: 'Message received.',
        channel_id: 'channel',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createDiscordAdapter({
      botToken: 'test-token',
      applicationId: 'app',
      webhookVerifier: () => false,
      logger: new ConsoleLogger('silent'),
      respondToChannelIds: [],
    });
    const chat = new Chat({
      userName: 'discord-poc',
      adapters: { discord: adapter },
      state: memoryState(),
      logger: 'silent',
    });
    chat.onNewMessage(async (thread) => {
      await thread.post('Message received.');
    });
    const envelope = {
      type: 'GATEWAY_MESSAGE_CREATE',
      timestamp: Date.now(),
      data: {
        id: 'message',
        guild_id: 'guild',
        channel_id: 'channel',
        author: { id: 'human', username: 'tester', bot: false },
        content: 'synthetic',
        timestamp: '2026-01-01T00:00:00.000Z',
        mentions: [],
        mention_roles: [],
        attachments: [],
      },
    };
    const request = () =>
      new Request('https://internal.invalid', {
        method: 'POST',
        headers: { 'x-discord-gateway-token': 'test-token' },
        body: JSON.stringify(envelope),
      });
    expect((await chat.webhooks.discord(request())).status).toBe(200);
    expect((await chat.webhooks.discord(request())).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain('/channels/channel/messages');
    expect(JSON.parse(String(options.body)).content).toBe('Message received.');
  });
});
