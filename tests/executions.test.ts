import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discord, DiscordAPIError } from '@discordkit/client';
import type { DiscordCall } from '../src/discord-tools';
import type { Env } from '../src/env';
import { Executions, type DiscordTurn } from '../src/executions';

const turn: DiscordTurn = {
  eventId: '100000000000000001',
  guildId: '100000000000000002',
  channelId: '100000000000000003',
  requesterId: '100000000000000004',
  triggeringMessage: '100000000000000005',
  scheduled: false,
  memoryRequest: false,
  deadline: Date.now() + 60_000,
};

const setup = () => {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec: (query: string, ...args: Array<string | number | null>) => {
        if (/^CREATE /i.test(query)) {
          db.exec(query);
          return;
        }
        const statement = db.prepare(query);
        if (/^(SELECT|WITH) /i.test(query)) {
          const rows = statement.all(...args);
          return { toArray: () => rows, one: () => rows[0] };
        }
        statement.run(...args);
      },
    },
    put: vi.fn<() => Promise<void>>(),
  } as unknown as DurableObjectStorage;
  const env = {
    DISCORD_BOT_TOKEN: 'test',
    DISCORD_APPLICATION_ID: '100000000000000006',
    DISCORD_CHANNEL_IDS: turn.channelId,
  } as Env;
  // These tests supply their own tool, so none uses the host callbacks.
  const host = {} as ConstructorParameters<typeof Executions>[2];
  return { db, executions: new Executions(storage, env, host) };
};

const send = (
  call: string,
  run: DiscordCall['definition']['run'],
): DiscordCall => ({
  name: 'send',
  input: {},
  call,
  definition: { write: true, run },
});

const failure = (status: number) =>
  new DiscordAPIError(
    new URL('https://discord.com/api/v10/channels/1/messages'),
    new Response(null, { status }),
    undefined,
  );

describe('Discord execution receipts', () => {
  afterEach(() => discord.clearSession());

  it('returns a saved result without repeating the side effect', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ message_id: 'sent' });
    const call = send('call-1', run);
    await expect(executions.run(turn, call)).resolves.toEqual({
      message_id: 'sent',
    });
    await expect(executions.run(turn, call)).resolves.toEqual({
      message_id: 'sent',
    });
    expect(run).toHaveBeenCalledOnce();
    db.close();
  });

  it('refuses an interrupted write and blocks new writes on recovery', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ ok: true });
    db.prepare('INSERT INTO discord_calls VALUES (?, ?, ?, ?, NULL, ?)').run(
      turn.eventId,
      'interrupted',
      'send',
      1,
      Date.now(),
    );
    await expect(
      executions.run(turn, send('interrupted', run)),
    ).rejects.toThrow('unknown outcome');
    await expect(executions.run(turn, send('new', run), true)).rejects.toThrow(
      'No new writes',
    );
    expect(run).not.toHaveBeenCalled();
    db.close();
  });

  it('reserves the write budget before executing calls', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ ok: true });
    for (const call of ['1', '2', '3', '4', '5', '6']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- exercise the per-turn budget
      await executions.run(turn, send(call, run));
    }
    await expect(executions.run(turn, send('7', run))).rejects.toThrow(
      'budget exhausted',
    );
    expect(run).toHaveBeenCalledTimes(6);
    db.close();
  });

  it('requires typing before each send, at no cost to the budget', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ message_id: 'sent' });
    const message = (call: string) =>
      executions.run(turn, {
        ...send(call, run),
        definition: { write: true, needsTyping: true, run },
      });
    const type = (call: string) =>
      executions.run(turn, {
        name: 'discord_start_typing',
        input: {},
        call,
        definition: { run: async () => ({ started: true }) },
      });
    const refused = { error: expect.stringContaining('discord_start_typing') };

    await expect(message('first')).resolves.toEqual(refused);
    expect(db.prepare('SELECT call FROM discord_calls').all()).toEqual([]);

    await type('typing-1');
    // Other writes, such as reactions, do not use up the typing call.
    await executions.run(
      turn,
      send('reaction', async () => ({ ok: true })),
    );
    await expect(message('first')).resolves.toEqual({ message_id: 'sent' });
    await expect(message('second')).resolves.toEqual(refused);
    expect(run).toHaveBeenCalledOnce();

    await type('typing-2');
    await expect(message('second')).resolves.toEqual({ message_id: 'sent' });
    db.close();
  });

  it('retries a confirmed rejection but never an uncertain failure', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockRejectedValueOnce(failure(429))
      .mockResolvedValueOnce({ message_id: 'sent' })
      .mockRejectedValueOnce(failure(502));
    await expect(
      executions.run(turn, send('fixed', run)),
    ).resolves.toMatchObject({
      retryable: true,
    });
    await expect(executions.run(turn, send('fixed', run))).resolves.toEqual({
      message_id: 'sent',
    });
    const uncertain = await executions.run(turn, send('other', run));
    expect(uncertain).not.toHaveProperty('retryable');
    await expect(executions.run(turn, send('other', run))).resolves.toEqual(
      uncertain,
    );
    expect(run).toHaveBeenCalledTimes(3);
    db.close();
  });

  it('drops modal definitions only when the write was confirmed not to happen', async () => {
    const { db, executions } = setup();
    const failing =
      (status: number): DiscordCall['definition']['run'] =>
      async (context) => {
        await context.saveModal(String(status), { title: 't' } as never);
        throw failure(status);
      };
    for (const status of [429, 502]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential writes
      await executions.run(turn, send(String(status), failing(status)));
    }
    expect(db.prepare('SELECT id FROM modals').all()).toEqual([
      { id: 'm:502' },
    ]);
    db.close();
  });
});
