import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';

const mocks = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'session' })),
  send: vi.fn(async () => ({ data: [{ type: 'user.message', id: 'input' }] })),
  list: vi.fn(),
}));
// oxlint-disable-next-line vitest/prefer-import-in-mock -- The double only implements session events.
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    public static NotFoundError = class extends Error {};
    public beta = {
      sessions: {
        create: mocks.create,
        events: { send: mocks.send, list: mocks.list },
      },
    };
  },
}));

import { Conversation } from '../src/conversation';

const setup = (legacySession = false, signingKey?: string) => {
  const db = new DatabaseSync(':memory:');
  if (legacySession) {
    db.exec(
      'CREATE TABLE conversation (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)',
    );
    db.prepare('INSERT INTO conversation (id, session_id) VALUES (1, ?)').run(
      'legacy-session',
    );
  }
  const sql = {
    exec: (query: string, ...params: Array<string | number | null>) => {
      const rows = db.prepare(query).all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const postReply = vi.fn(async () => {
    /* empty */
  });
  const startTyping = vi
    .fn<(threadId: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const runDiscordTool = vi.fn(async () => ({
    content: '{"name":"general"}',
    isError: false,
  }));
  const env = {
    ANTHROPIC_API_KEY: 'key',
    ANTHROPIC_WEBHOOK_SIGNING_KEY: signingKey,
    CMA_AGENT_ID: 'agent',
    CMA_ENVIRONMENT_ID: 'env',
    CMA_MEMORY_STORE_ID: 'shared-store',
    INGRESS: { getByName: () => ({ postReply, startTyping, runDiscordTool }) },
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
  return {
    conversation: new Conversation(ctx, env),
    db,
    postReply,
    startTyping,
    runDiscordTool,
  };
};

const pauseForChannelLookup = async function* pauseForChannelLookup() {
  yield {
    id: 'pause',
    type: 'session.status_idle',
    stop_reason: { type: 'requires_action', event_ids: ['call'] },
  };
  yield {
    id: 'call',
    type: 'agent.custom_tool_use',
    name: 'discord_get_channel',
    input: {},
  };
  yield { id: 'input', type: 'user.message' };
};

describe('durable CMA conversation', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mocks.list.mockReset();
  });

  it('answers a webhook tool pause once and posts only after the resumed turn ends', async () => {
    const answered = async function* () {
      yield {
        id: 'result',
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'call',
      };
      yield {
        id: 'pause',
        type: 'session.status_idle',
        stop_reason: { type: 'requires_action', event_ids: ['call'] },
      };
      yield {
        id: 'call',
        type: 'agent.custom_tool_use',
        name: 'discord_get_channel',
        input: {},
      };
      yield { id: 'input', type: 'user.message' };
    };
    const finished = async function* () {
      yield {
        id: 'end',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
      };
      yield {
        id: 'reply',
        type: 'agent.message',
        content: [{ type: 'text', text: 'Channel found' }],
      };
      yield {
        id: 'result',
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'call',
      };
      yield { id: 'input', type: 'user.message' };
    };
    mocks.list
      .mockImplementationOnce(pauseForChannelLookup)
      .mockImplementationOnce(answered)
      .mockImplementationOnce(finished);
    const { conversation, db, postReply, runDiscordTool } = setup(false, 'key');
    await conversation.enqueue(
      'trigger',
      'thread',
      'user',
      'Tell me about this channel',
    );
    await conversation.alarm();
    await conversation.onSessionEvent('session', false);
    expect(runDiscordTool).toHaveBeenCalledExactlyOnceWith(
      'thread',
      'trigger',
      'discord_get_channel',
      {},
    );
    expect(mocks.send).toHaveBeenLastCalledWith('session', {
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: 'call',
          is_error: false,
          content: [{ type: 'text', text: '{"name":"general"}' }],
        },
      ],
    });
    await conversation.onSessionEvent('session', false);
    expect(runDiscordTool).toHaveBeenCalledOnce();
    expect(postReply).not.toHaveBeenCalled();
    await conversation.onSessionEvent('session', false);
    expect(db.prepare('SELECT phase, reply FROM jobs').get()).toEqual({
      phase: 'reply',
      reply: 'Channel found',
    });
    await conversation.alarm();
    expect(postReply).toHaveBeenCalledExactlyOnceWith(
      'thread',
      'trigger',
      'Channel found',
    );
    db.close();
  });

  it('does not repeat a tool after the CMA result submission fails', async () => {
    mocks.list.mockImplementation(pauseForChannelLookup);
    const { conversation, db, runDiscordTool } = setup(false, 'key');
    await conversation.enqueue('trigger', 'thread', 'user', 'Find the topic');
    await conversation.alarm();
    mocks.send.mockRejectedValueOnce(new Error('network'));
    await expect(conversation.onSessionEvent('session', false)).rejects.toThrow(
      'network',
    );
    await conversation.onSessionEvent('session', false);
    expect(runDiscordTool).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenLastCalledWith('session', {
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: 'call',
          is_error: false,
          content: [{ type: 'text', text: '{"name":"general"}' }],
        },
      ],
    });
    db.close();
  });

  it('does not repeat an interrupted tool with an unknown outcome', async () => {
    mocks.list.mockImplementation(pauseForChannelLookup);
    const { conversation, db, runDiscordTool } = setup(false, 'key');
    await conversation.enqueue('trigger', 'thread', 'user', 'Find the topic');
    await conversation.alarm();
    db.prepare(
      'INSERT INTO tool_executions (id, result, created_at) VALUES (?, NULL, 0)',
    ).run('call');
    await conversation.onSessionEvent('session', false);
    expect(runDiscordTool).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenLastCalledWith('session', {
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: 'call',
          is_error: true,
          content: [
            { type: 'text', text: expect.stringContaining('unknown outcome') },
          ],
        },
      ],
    });
    db.close();
  });

  it('reports a Worker RPC failure separately from a Discord rejection', async () => {
    mocks.list.mockImplementationOnce(pauseForChannelLookup);
    const { conversation, db, runDiscordTool } = setup(false, 'key');
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* empty */
    });
    runDiscordTool.mockRejectedValueOnce(new Error('Internal RPC detail'));
    await conversation.enqueue('trigger', 'thread', 'user', 'Find the topic');
    await conversation.alarm();
    await conversation.onSessionEvent('session', false);
    expect(mocks.send).toHaveBeenLastCalledWith('session', {
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: 'call',
          is_error: true,
          content: [
            {
              type: 'text',
              text: 'The Discord tool execution has an unknown outcome and was not repeated.',
            },
          ],
        },
      ],
    });
    db.close();
  });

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
    const { conversation, db, postReply, startTyping } = setup();
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.enqueue('two', 'thread', 'another-user', 'second');
    expect(startTyping).not.toHaveBeenCalled();
    await conversation.alarm();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(startTyping).toHaveBeenCalledExactlyOnceWith('thread');
    await conversation.alarm();
    expect(postReply).not.toHaveBeenCalled();
    await conversation.alarm();
    expect(postReply).toHaveBeenNthCalledWith(
      1,
      'thread',
      'one',
      'Hello @\u200Beveryone',
    );
    expect(startTyping).toHaveBeenCalledOnce();
    await conversation.alarm();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT count(*) AS count FROM jobs').get()?.count).toBe(
      1,
    );
    await conversation.alarm();
    await conversation.alarm();
    expect(postReply).toHaveBeenNthCalledWith(
      2,
      'thread',
      'two',
      'Hello @\u200Beveryone',
    );
    db.close();
  });

  it('refreshes typing while waiting even if Discord rejects an indicator', async () => {
    mocks.list.mockImplementation(async function* pendingEvents() {
      yield { id: 'input', type: 'user.message' };
    });

    const { conversation, db, postReply, startTyping } = setup();
    startTyping.mockRejectedValueOnce(new Error('Discord unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      /* empty */
    });
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.alarm();
    expect(warn).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledOnce();
    await conversation.alarm();
    expect(startTyping.mock.calls).toEqual([['thread'], ['thread']]);
    expect(postReply).not.toHaveBeenCalled();
    db.close();
  });

  it('refreshes typing without polling and processes a matching webhook only once', async () => {
    const { conversation, db, postReply, startTyping } = setup(false, 'key');
    mocks.list.mockImplementation(async function* finishedEvents() {
      yield {
        id: 'idle',
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
      };
      yield {
        id: 'answer',
        type: 'agent.message',
        content: [{ type: 'text', text: 'Done' }],
      };
      yield { id: 'input', type: 'user.message' };
    });
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.alarm();
    await conversation.alarm();
    await conversation.onSessionEvent('unrelated', false);
    expect(startTyping).toHaveBeenCalledTimes(2);
    expect(mocks.list).not.toHaveBeenCalled();
    await conversation.onSessionEvent('session', false);
    await conversation.onSessionEvent('session', false);
    await conversation.alarm();
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(postReply).toHaveBeenCalledExactlyOnceWith('thread', 'one', 'Done');
    db.close();
  });

  it('checks for a reply once at the deadline without a webhook', async () => {
    const { conversation, db, postReply } = setup(false, 'key');
    mocks.list.mockImplementation(async function* pendingEvents() {
      yield { id: 'input', type: 'user.message' };
    });
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.alarm();
    db.prepare('UPDATE jobs SET started_at = ?').run(
      Date.now() - 15 * 60 * 1000,
    );
    await conversation.alarm();
    await conversation.alarm();
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(postReply).toHaveBeenCalledExactlyOnceWith(
      'thread',
      'one',
      expect.stringContaining("couldn't complete"),
    );
    db.close();
  });

  it('deduplicates a message after its original job completes', async () => {
    const { conversation, db } = setup();
    await conversation.enqueue('one', 'thread', 'user', 'first');
    db.prepare('DELETE FROM jobs WHERE id = ?').run('one');
    await conversation.enqueue('one', 'thread', 'user', 'first');
    expect(db.prepare('SELECT count(*) AS count FROM jobs').get()?.count).toBe(
      0,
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
      first.db.prepare('SELECT memory_store_id FROM conversation').get()
        ?.memory_store_id,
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
    vi.spyOn(console, 'error').mockImplementation(() => {
      /* empty */
    });
    const { conversation, db, postReply } = setup();
    await conversation.enqueue('one', 'thread', 'user', 'first');
    await conversation.alarm();
    await conversation.alarm();
    await conversation.alarm();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(postReply).toHaveBeenCalledWith(
      'thread',
      'one',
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
      db.prepare('SELECT memory_store_id FROM conversation').get()
        ?.memory_store_id,
    ).toBe('shared-store');
    db.close();
  });
});
