import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';

const mocks = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'session' })),
  send: vi.fn(async () => ({ data: [{ type: 'user.message', id: 'input' }] })),
  list: vi.fn(),
}));
vi.mock(import('@anthropic-ai/sdk'), () => ({
  default: class {
    public beta = {
      sessions: {
        create: mocks.create,
        events: { send: mocks.send, list: mocks.list },
      },
    };
  },
}));

import { Conversation } from '../src/conversation';

const setup = (legacySession = false) => {
  const db = new DatabaseSync(':memory:');
  if (legacySession) {
    db.exec(
      'CREATE TABLE conversation (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)',
    );
    db.prepare(
      'INSERT INTO conversation (id, session_id) VALUES (1, ?)',
    ).run('legacy-session');
  }
  const sql = {
    exec: (query: string, ...params: Array<string | number | null>) => {
      const rows = db.prepare(query).all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const postReply = vi.fn(async () => { /* empty */ });
  const env = {
    ANTHROPIC_API_KEY: 'key',
    CMA_AGENT_ID: 'agent',
    CMA_ENVIRONMENT_ID: 'env',
    CMA_MEMORY_STORE_ID: 'shared-store',
    INGRESS: { getByName: () => ({ postReply }) },
  } as unknown as Env;
  let alarm: number | null = null;
  const ctx = {
    blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
    storage: {
      sql,
      getAlarm: async () => alarm,
      setAlarm: async (value: number) => {
        alarm = value;
      },
    },
  } as unknown as DurableObjectState;
  return { conversation: new Conversation(ctx, env), db, postReply };
};

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('durable CMA conversation', () => {
  it('serializes channel messages, reuses the session, and posts only text after end_turn', async () => {
    mocks.list.mockImplementation(() => {
      const events = [
        {
          id: 'idle',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
        {
          id: 'answer',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Hello @everyone' }],
        },
        { id: 'input', type: 'user.message' },
      ];
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () =>
            events.length
              ? { value: events.shift(), done: false }
              : { value: undefined, done: true },
        }),
      };
    });
    const { conversation, db, postReply } = setup();
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.enqueue('two', 'thread', 'user', 'second');
    await conversation.alarm();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledOnce();
    await conversation.alarm();
    expect(postReply).not.toHaveBeenCalled();
    await conversation.alarm();
    expect(postReply).toHaveBeenCalledWith('thread', 'Hello @\u200Beveryone');
    await conversation.alarm();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT count(*) AS count FROM jobs').get()?.count).toBe(
      1,
    );
    db.close();
  });

  it('keeps separate objects on separate sessions', async () => {
    mocks.create
      .mockResolvedValueOnce({ id: 'session-one' })
      .mockResolvedValueOnce({ id: 'session-two' });
    const first = setup();
    const second = setup();
    await first.conversation.enqueue('one', 'thread-one', 'user', 'first');
    await second.conversation.enqueue('two', 'thread-two', 'user', 'second');
    await first.conversation.alarm();
    await second.conversation.alarm();
    expect(
      first.db.prepare('SELECT session_id FROM conversation').get()?.session_id,
    ).toBe('session-one');
    expect(
      first.db
        .prepare('SELECT memory_store_id FROM conversation')
        .get()?.memory_store_id,
    ).toBe('shared-store');
    expect(
      second.db.prepare('SELECT session_id FROM conversation').get()
        ?.session_id,
    ).toBe('session-two');
    first.db.close();
    second.db.close();
  });

  it('does not resubmit an input after an ambiguous submission failure', async () => {
    mocks.send.mockRejectedValueOnce(new Error('network'));
    vi.spyOn(console, 'error').mockImplementation(() => { /* empty */ });
    const { conversation, db, postReply } = setup();
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.alarm();
    await conversation.alarm();
    await conversation.alarm();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(postReply).toHaveBeenCalledWith(
      'thread',
      expect.stringContaining("couldn't complete"),
    );
    db.close();
  });

  it('replaces sessions that predate the attached memory store', async () => {
    const { conversation, db } = setup(true);
    mocks.create.mockResolvedValueOnce({ id: 'memory-session' });
    await conversation.enqueue('new', 'thread', 'user', 'first');
    await conversation.alarm();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(
      db.prepare('SELECT session_id FROM conversation').get()?.session_id,
    ).toBe('memory-session');
    expect(
      db
        .prepare('SELECT memory_store_id FROM conversation')
        .get()?.memory_store_id,
    ).toBe('shared-store');
    db.close();
  });
});
