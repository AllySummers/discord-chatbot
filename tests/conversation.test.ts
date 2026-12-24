import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import { Conversation } from '../src/conversation';
import type { Env } from '../src/env';
import { parseGatewayMessage, type ChannelMessage } from '../src/policy';

const mocks = vi.hoisted(() => ({
  create: vi.fn<() => Promise<{ id: string }>>(),
  upload: vi.fn<(input: { file: File }) => Promise<{ id: string }>>(),
  add: vi.fn<
    (
      session: string,
      input: unknown,
    ) => Promise<{ type: string; mount_path: string }>
  >(),
  send: vi.fn<(session: string, input: unknown) => Promise<unknown>>(),
  list: vi.fn<() => AsyncIterable<unknown>>(),
  runTool: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  typing: vi.fn<(request: { channel: string }) => Promise<void>>(),
  register: vi.fn<(channel: string) => Promise<void>>(),
}));

// oxlint-disable-next-line vitest/prefer-import-in-mock -- Only use the SDK surface exercised by the worker.
vi.mock('@anthropic-ai/sdk', () => ({
  NotFoundError: class extends Error {},
  default: class {
    public files = { upload: mocks.upload };
    public beta = {
      sessions: {
        create: mocks.create,
        resources: { add: mocks.add },
        events: { send: mocks.send, list: mocks.list },
      },
    };
  },
}));

vi.mock(import('../src/discord-tools'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, runDiscordTool: mocks.runTool };
});

vi.mock(import('../src/discordkit-rest'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    Discord: class extends original.Discord {
      public override readonly typing = mocks.typing;
    },
  };
});

const channel = '100000000000000001';
const guild = '100000000000000002';
const user = '100000000000000003';
const now = 1_800_000_000_000;
const incoming = (id: string, explicit = true): ChannelMessage => ({
  id,
  guildId: guild,
  channelId: channel,
  author: { id: user, name: 'Friend' },
  text: 'Could someone help?',
  explicit,
  mentions: [],
  reply: null,
  timestamp: new Date(now).toISOString(),
});

const setup = (
  options: Partial<Env> = {},
  db = new DatabaseSync(':memory:'),
) => {
  const sql = {
    exec: (query: string, ...params: Array<string | number | null>) => {
      const rows = db.prepare(query).all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const { runTool } = mocks;
  runTool.mockResolvedValue({ message_id: 'sent' });
  const env = {
    DISCORD_GUILD_ID: guild,
    SESSION_ROUTES: { getByName: () => ({ register: mocks.register }) },
    DISCORD_AMBIENT_CHANNEL_IDS: channel,
    ANTHROPIC_API_KEY: 'key',
    ANTHROPIC_WEBHOOK_SIGNING_KEY: 'signed',
    CMA_AGENT_ID: 'agent',
    CMA_ENVIRONMENT_ID: 'env',
    CMA_MEMORY_STORE_ID: 'shared-store',
    DISCORD_BOT_TOKEN: 'token',
    DISCORD_APPLICATION_ID: '100000000000000004',
    ...options,
  } as unknown as Env;
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  let alarmFails = false;
  const ctx = {
    blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
    waitUntil: () => {
      /* Test promises settle in the same turn. */
    },
    storage: {
      sql,
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        if (alarmFails) {
          alarmFails = false;
          throw new Error('alarm failed');
        }
        alarm = at;
      },
    },
  } as unknown as DurableObjectState;
  const conversation = new Conversation(ctx, env);
  const tick = async (after = 0) => {
    vi.setSystemTime(Date.now() + after);
    alarm = null;
    await conversation.alarm();
  };
  return {
    db,
    values,
    conversation,
    runTool,
    tick,
    alarmAt: () => alarm,
    failNextAlarm: () => {
      alarmFails = true;
    },
  };
};

const events = (...entries: unknown[]) =>
  async function* sequence() {
    yield* entries;
    yield { id: 'input', type: 'user.message' };
  };
const ended = {
  id: 'end',
  type: 'session.status_idle',
  stop_reason: { type: 'end_turn' },
};
const pause = (ids: string[]) => ({
  id: 'pause',
  type: 'session.status_idle',
  stop_reason: { type: 'requires_action', event_ids: ids },
});
const tool = (id: string, name = 'discord_add_reaction') => ({
  id,
  name,
  type: 'agent.custom_tool_use',
  input: { emoji: '👍' },
});

describe('Discord conversation queue', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(now);
    mocks.create.mockResolvedValue({ id: 'session' });
    mocks.typing.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue({
      data: [{ id: 'input', type: 'user.message' }],
    });
    mocks.list.mockImplementation(events(ended));
  });
  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    discord.clearSession();
    vi.useRealTimers();
  });

  it('queues a scheduled message once and sends the exact content without invoking CMA', async () => {
    const { conversation, db, tick, runTool } = setup();
    const task = {
      guildId: guild,
      channelId: channel,
      creatorId: user,
      sourceMessageId: '100000000000000005',
      callId: 'call',
      mode: 'message' as const,
      content: 'Game night!',
    };
    await conversation.receiveScheduledTask(task, 'schedule', now / 1000);
    await conversation.receiveScheduledTask(task, 'schedule', now / 1000);
    expect(db.prepare('SELECT id FROM jobs').all()).toHaveLength(1);
    await tick();
    expect(runTool).toHaveBeenCalledOnce();
    expect(runTool).toHaveBeenCalledWith(
      expect.objectContaining({ triggeringMessage: task.sourceMessageId }),
      'discord_send_message',
      { content: task.content },
    );
    expect(mocks.send).not.toHaveBeenCalled();
    await conversation.receiveScheduledTask(task, 'schedule', now / 1000);
    expect(db.prepare('SELECT id FROM jobs').all()).toHaveLength(0);
    db.close();
  });

  it('routes a scheduled agent task through the regular channel session', async () => {
    const { conversation, tick, db } = setup();
    await conversation.receiveScheduledTask(
      {
        guildId: guild,
        channelId: channel,
        creatorId: user,
        sourceMessageId: '100000000000000005',
        callId: 'call',
        mode: 'agent',
        content: 'Check the poll',
      },
      'schedule',
      now / 1000,
    );
    await tick();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.send.mock.calls[0])).toContain(
      'Check the poll',
    );
    expect(JSON.stringify(mocks.send.mock.calls[0])).toContain('scheduled');
    db.close();
  });

  it('does not replay a scheduled send interrupted after starting', async () => {
    const { conversation, db, tick, runTool } = setup();
    await conversation.receiveScheduledTask(
      {
        guildId: guild,
        channelId: channel,
        creatorId: user,
        sourceMessageId: '100000000000000005',
        callId: 'call',
        mode: 'message',
        content: 'Hello',
      },
      'schedule',
      now / 1000,
    );
    db.prepare("UPDATE jobs SET phase = 'scheduled_sending'").run();
    await tick();
    expect(runTool).not.toHaveBeenCalled();
    expect(db.prepare('SELECT id FROM jobs').all()).toEqual([]);
    db.close();
  });

  it('binds modal submissions to the opening user and expires them', async () => {
    const { conversation, values } = setup();
    const modal = { custom_id: 'cma:signup', title: 'Sign up', components: [] };
    values.set('modal:template', modal);
    const opened = await conversation.openModal(
      'template',
      user,
      '100000000000000005',
    );
    expect(opened?.custom_id).toMatch(/^cma:s:/);
    const id = opened!.custom_id.slice(6);
    await expect(
      conversation.modalSubmission(id, '100000000000000099'),
    ).resolves.toBeUndefined();
    await expect(conversation.modalSubmission(id, user)).resolves.toEqual({
      sourceMessageId: '100000000000000005',
      action: 'signup',
    });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await expect(
      conversation.modalSubmission(id, user),
    ).resolves.toBeUndefined();
  });

  it('does not deduplicate a message before its recovery alarm is scheduled', async () => {
    const { conversation, db, failNextAlarm } = setup();
    failNextAlarm();
    await expect(conversation.accept(incoming('retry'))).rejects.toThrow(
      'alarm failed',
    );
    expect(db.prepare('SELECT id FROM seen_messages').all()).toEqual([]);
    await conversation.accept(incoming('retry'));
    expect(db.prepare('SELECT id FROM jobs').all()).toEqual([{ id: 'retry' }]);
    db.close();
  });

  it('accepts gateway messages without checking public permissions', async () => {
    const { conversation, db } = setup();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    await conversation.receiveGatewayMessage(incoming('private'));
    expect(db.prepare('SELECT id FROM jobs').all()).toEqual([
      { id: 'private' },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    db.close();
  });

  it('does not submit a turn when session route registration fails', async () => {
    const { conversation, tick, db } = setup();
    mocks.register.mockRejectedValueOnce(new Error('storage unavailable'));
    await conversation.accept(incoming('route-failure'));
    await tick();
    expect(mocks.send).not.toHaveBeenCalled();
    db.close();
  });

  it('keeps the session for direct requests and discards final text', async () => {
    const { db, conversation, tick, runTool } = setup();
    mocks.list.mockImplementation(
      events(ended, {
        id: 'text',
        type: 'agent.message',
        content: [{ type: 'text', text: 'Never send this' }],
      }),
    );
    await conversation.accept(incoming('first'));
    await conversation.accept(incoming('second'));
    await tick();
    await conversation.onSessionEvent('session', false);
    await tick();
    await conversation.onSessionEvent('session', false);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(mocks.register.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.send.mock.invocationCallOrder[0],
    );
    expect(runTool).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM jobs').all()).toEqual([]);
    db.close();
  });

  it('starts and refreshes typing when the agent requests it', async () => {
    const { conversation, db, tick, alarmAt } = setup();
    await conversation.accept(incoming('typing'));
    await tick();
    expect(mocks.typing).not.toHaveBeenCalled();
    mocks.list.mockImplementation(
      events(pause(['typing-call']), {
        ...tool('typing-call', 'discord_start_typing'),
        input: {},
      }),
    );
    await conversation.onSessionEvent('session', false);
    expect(mocks.typing).toHaveBeenCalledExactlyOnceWith({ channel });
    expect(alarmAt()).toBe(now + 8000);
    await tick(8000);
    expect(mocks.typing).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenCalledOnce();
    mocks.list.mockImplementation(events(ended));
    await conversation.onSessionEvent('session', false);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(mocks.typing).toHaveBeenCalledTimes(2);
    db.close();
  });

  it('starts a new message promptly when an old deadline alarm remains', async () => {
    const { conversation, tick, alarmAt } = setup();
    await conversation.accept(incoming('first'));
    await tick();
    expect(alarmAt()).toBe(now + 3 * 60_000);
    await conversation.onSessionEvent('session', false);
    await conversation.accept(incoming('second'));
    expect(alarmAt()).toBe(now + 1000);
    await tick(1000);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it('refreshes typing after a conversation object restarts', async () => {
    const first = setup();
    await first.conversation.accept(incoming('restart'));
    await first.tick();
    mocks.list.mockImplementation(
      events(pause(['typing-call']), {
        ...tool('typing-call', 'discord_start_typing'),
        input: {},
      }),
    );
    await first.conversation.onSessionEvent('session', false);
    const restarted = setup({}, first.db);
    await restarted.tick(8000);
    expect(mocks.typing).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenCalledOnce();
    mocks.list.mockImplementation(events(ended));
    await restarted.conversation.onSessionEvent('session', false);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    first.db.close();
  });

  it('allows an ambient turn to start typing', async () => {
    const { conversation, tick, alarmAt, db } = setup();
    await conversation.accept(incoming('ambient-typing', false));
    await tick(2000);
    expect(mocks.typing).not.toHaveBeenCalled();
    mocks.list.mockImplementation(
      events(pause(['typing-call']), {
        ...tool('typing-call', 'discord_start_typing'),
        input: {},
      }),
    );
    await conversation.onSessionEvent('session', false);
    expect(mocks.typing).toHaveBeenCalledExactlyOnceWith({ channel });
    expect(alarmAt()).toBe(now + 10_000);
    db.close();
  });

  it('checks a waiting turn at three and ten minutes when webhooks do not arrive', async () => {
    const { conversation, tick, alarmAt, db } = setup();
    mocks.list.mockImplementation(events());
    await conversation.accept(incoming('fallback'));
    await tick();
    expect(alarmAt()).toBe(now + 3 * 60_000);
    await tick(3 * 60_000);
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(alarmAt()).toBe(now + 10 * 60_000);
    mocks.list.mockImplementation(events(ended));
    await tick(7 * 60_000);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT * FROM jobs').all()).toEqual([]);
    db.close();
  });

  it('reuses a persisted session after the channel object restarts', async () => {
    const first = setup();
    await first.conversation.accept(incoming('before'));
    await first.tick();
    await first.conversation.onSessionEvent('session', false);
    const restarted = setup({}, first.db);
    await restarted.conversation.accept(incoming('after'));
    await restarted.tick();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls.map(([session]) => session)).toEqual([
      'session',
      'session',
    ]);
    first.db.close();
  });

  it.each([
    ['agent revision', { CMA_AGENT_REVISION: '2' }],
    ['environment', { CMA_ENVIRONMENT_ID: 'new-environment' }],
    ['memory store', { CMA_MEMORY_STORE_ID: 'new-store' }],
  ])('creates a fresh session when the %s changes', async (_label, changed) => {
    mocks.create
      .mockResolvedValueOnce({ id: 'old-session' })
      .mockResolvedValueOnce({ id: 'new-session' });
    const first = setup({ CMA_AGENT_REVISION: '1' });
    await first.conversation.accept(incoming('before-change'));
    await first.tick();
    await first.conversation.onSessionEvent('old-session', false);
    const restarted = setup({ CMA_AGENT_REVISION: '1', ...changed }, first.db);
    await restarted.conversation.accept(incoming('after-change'));
    await restarted.tick();
    expect(mocks.send.mock.calls.map(([session]) => session)).toEqual([
      'old-session',
      'new-session',
    ]);
    first.db.close();
  });

  it('keeps separate sessions for separate channel objects', async () => {
    mocks.create
      .mockResolvedValueOnce({ id: 'first-session' })
      .mockResolvedValueOnce({ id: 'second-session' });
    const first = setup();
    const otherChannel = '100000000000000009';
    const second = setup();
    await first.conversation.accept(incoming('first'));
    await second.conversation.accept({
      ...incoming('second'),
      channelId: otherChannel,
    });
    await first.tick();
    await second.tick();
    expect(mocks.send.mock.calls.map(([session]) => session)).toEqual([
      'first-session',
      'second-session',
    ]);
    expect(mocks.register.mock.calls.map(([name]) => name)).toEqual([
      `${guild}:${channel}`,
      `${guild}:${otherChannel}`,
    ]);
    first.db.close();
    second.db.close();
  });

  it('coalesces opted-in ambient messages and lets the agent decide whether to act', async () => {
    const { conversation, tick, db, runTool } = setup();
    await conversation.accept(incoming('first', false));
    await conversation.accept({
      ...incoming('burst', false),
      text: 'A follow-up in the same burst',
    });
    await tick();
    expect(mocks.send).not.toHaveBeenCalled();
    await tick(2000);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.send.mock.calls)).toContain(
      'A follow-up in the same burst',
    );
    await conversation.onSessionEvent('session', false);
    expect(runTool).not.toHaveBeenCalled();
    db.close();
  });

  it('does not start the agent for ambient messages outside the opt-in channels', async () => {
    const { conversation, db, tick } = setup({
      DISCORD_AMBIENT_CHANNEL_IDS: '',
    });
    await conversation.accept(incoming('off', false));
    await tick(2000);
    expect(mocks.create).not.toHaveBeenCalled();
    db.close();
  });

  it('downloads and mounts a native Discord voice message without interpreting it', async () => {
    const { conversation, db, tick } = setup();
    const audio = new Uint8Array([79, 103, 103, 83, 0, 255]);
    const url =
      'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=123&is=456&hm=abc';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(audio));
    vi.stubGlobal('fetch', fetchMock);
    mocks.upload.mockResolvedValue({ id: 'voice-file' });
    mocks.add.mockResolvedValue({
      type: 'file',
      mount_path: '/mnt/session/uploads/voice-file',
    });

    const message = parseGatewayMessage(
      {
        type: 'GATEWAY_MESSAGE_CREATE',
        data: {
          id: '100000000000000005',
          guild_id: guild,
          channel_id: channel,
          type: 0,
          flags: 8192, // IS_VOICE_MESSAGE
          author: { id: user },
          content: '',
          attachments: [
            {
              id: '2',
              filename: 'voice-message.ogg',
              content_type: 'audio/ogg',
              size: audio.byteLength,
              url,
              duration_secs: 1.5,
              waveform: 'AA==',
            },
          ],
        },
      },
      {
        DISCORD_GUILD_ID: guild,
        DISCORD_APPLICATION_ID: '100000000000000004',
      },
    );
    expect(message).toBeDefined();
    await conversation.receiveGatewayMessage(message!);
    await tick(2000);

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(new URL(url), {
      redirect: 'error',
    });
    expect(mocks.upload).toHaveBeenCalledOnce();
    const [[{ file }]] = mocks.upload.mock.calls;
    expect(file.name).toBe('voice-message.ogg');
    expect(file.type).toBe('audio/ogg');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
    expect(mocks.add).toHaveBeenCalledWith('session', {
      type: 'file',
      file_id: 'voice-file',
    });
    expect(mocks.send).toHaveBeenCalledWith('session', {
      events: [
        {
          type: 'user.message',
          content: [
            {
              type: 'text',
              text: expect.stringContaining('/mnt/session/uploads/voice-file'),
            },
          ],
        },
      ],
    });
    db.close();
  });

  it('deduplicates completed messages and rate limits direct requests before CMA', async () => {
    const { conversation, db, tick } = setup();
    await conversation.accept(incoming('first'));
    await tick();
    await conversation.onSessionEvent('session', false);
    await conversation.accept(incoming('first'));
    for (const id of ['2', '3', '4', '5', '6', '7']) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      await conversation.accept(incoming(id));
    }
    expect(
      db
        .prepare('SELECT id FROM jobs ORDER BY rowid')
        .all()
        .map(({ id }) => id),
    ).toEqual(['2', '3', '4', '5', '6']);
    db.close();
  });

  it('routes a thread response and its session events to the thread', async () => {
    const thread = '100000000000000009';
    const { conversation, db, tick, runTool } = setup();
    mocks.list.mockImplementation(
      events(pause(['reply']), tool('reply', 'discord_send_message')),
    );
    await conversation.receiveGatewayMessage({
      ...incoming('trigger'),
      channelId: thread,
    });
    await tick();
    expect(mocks.register).toHaveBeenCalledExactlyOnceWith(
      `${guild}:${thread}`,
    );
    await conversation.onSessionEvent('session', false);
    expect(runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        currentChannel: thread,
        triggeringMessage: 'trigger',
        outputSession: expect.objectContaining({ id: 'session' }),
      }),
      'discord_send_message',
      expect.anything(),
    );
    db.close();
  });

  it('reuses a Discord reaction result after a failed CMA submission and finishes silently', async () => {
    const { conversation, db, tick, runTool } = setup({
      ANTHROPIC_WEBHOOK_SIGNING_KEY: 'signed',
    });
    mocks.list.mockImplementation(
      events(pause(['reaction']), tool('reaction')),
    );
    await conversation.accept(incoming('trigger'));
    await tick();
    mocks.send.mockRejectedValueOnce(new Error('network'));
    await expect(conversation.onSessionEvent('session', false)).rejects.toThrow(
      'network',
    );
    await conversation.onSessionEvent('session', false);
    expect(runTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        currentChannel: channel,
        triggeringMessage: 'trigger',
        callId: 'reaction',
      }),
      'discord_add_reaction',
      { emoji: '👍' },
    );
    mocks.list.mockImplementation(events(ended));
    await conversation.onSessionEvent('session', false);
    expect(db.prepare('SELECT * FROM jobs').all()).toEqual([]);
    db.close();
  });

  it('never retries an interrupted execution and enforces the write budget', async () => {
    const { conversation, db, tick, runTool } = setup();
    const ids = ['interrupted', 'second', 'third', 'over-budget'];
    mocks.list.mockImplementation(
      events(pause(ids), ...ids.toReversed().map((id) => tool(id))),
    );
    await conversation.accept(incoming('trigger'));
    await tick();
    db.prepare('INSERT INTO tool_executions VALUES (?, NULL, ?)').run(
      'interrupted',
      now,
    );
    await conversation.onSessionEvent('session', false);
    expect(
      runTool.mock.calls.map(
        ([context]) => (context as { callId: string }).callId,
      ),
    ).toEqual(['second', 'third']);
    expect(mocks.send.mock.calls.slice(1).map(([, input]) => input)).toEqual([
      expect.objectContaining({
        events: [expect.objectContaining({ is_error: true })],
      }),
      expect.objectContaining({
        events: [expect.objectContaining({ is_error: false })],
      }),
      expect.objectContaining({
        events: [expect.objectContaining({ is_error: false })],
      }),
      expect.objectContaining({
        events: [expect.objectContaining({ is_error: true })],
      }),
    ]);
    db.close();
  });

  it('migrates the old queue and accepts native events afterward', async () => {
    const old = new DatabaseSync(':memory:');
    old.exec(`CREATE TABLE jobs (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT NOT NULL,
      content TEXT NOT NULL, phase TEXT NOT NULL, event_id TEXT,
      started_at INTEGER NOT NULL, reply TEXT, attempts INTEGER NOT NULL DEFAULT 0
    )`);
    old
      .prepare(
        'INSERT INTO jobs (id, thread_id, user_id, content, phase, started_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('old', 'discord:old', user, 'Legacy content', 'queued', now);
    const { db, conversation, tick } = setup({}, old);
    expect(db.prepare('SELECT id FROM jobs').all()).toEqual([]);
    await conversation.accept(incoming('native'));
    await tick();
    expect(db.prepare('SELECT channel_id FROM jobs').get()?.channel_id).toBe(
      channel,
    );
    expect(mocks.send).toHaveBeenCalledOnce();
    db.close();
  });

  it('refreshes a legacy session without detaching shared memory', async () => {
    const { conversation, db, tick } = setup();
    db.prepare(
      'INSERT INTO conversation (id, session_id, memory_store_id) VALUES (1, ?, ?)',
    ).run('legacy', 'shared-store');
    await conversation.accept(incoming('trigger'));
    await tick();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(
      db.prepare('SELECT session_id, memory_store_id FROM conversation').get(),
    ).toEqual({
      session_id: 'session',
      memory_store_id: 'shared-store',
    });
    db.close();
  });
});
