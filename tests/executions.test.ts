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
  const schedules = {
    create: vi.fn<() => Promise<unknown>>(),
    list: vi.fn<() => Promise<unknown>>(),
    cancel: vi.fn<() => Promise<boolean>>(),
  };
  return { db, executions: new Executions(storage, env, schedules) };
};

describe('Discord execution receipts', () => {
  afterEach(() => discord.clearSession());

  it('returns a saved result without repeating the side effect', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ message_id: 'sent' });
    const call: DiscordCall = {
      name: 'send',
      input: {},
      call: 'call-1',
      definition: { write: true, run },
    };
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
      executions.run(turn, {
        name: 'send',
        input: {},
        call: 'interrupted',
        definition: { write: true, run },
      }),
    ).rejects.toThrow('unknown outcome');
    await expect(
      executions.run(
        turn,
        {
          name: 'send',
          input: {},
          call: 'new',
          definition: { write: true, run },
        },
        true,
      ),
    ).rejects.toThrow('No new writes');
    expect(run).not.toHaveBeenCalled();
    db.close();
  });

  it('reserves the write budget before executing calls', async () => {
    const { db, executions } = setup();
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockResolvedValue({ ok: true });
    for (const call of ['1', '2', '3']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- exercise the per-turn budget
      await executions.run(turn, {
        name: 'send',
        input: {},
        call,
        definition: { write: true, run },
      });
    }
    await expect(
      executions.run(turn, {
        name: 'send',
        input: {},
        call: '4',
        definition: { write: true, run },
      }),
    ).rejects.toThrow('budget exhausted');
    expect(run).toHaveBeenCalledTimes(3);
    db.close();
  });

  it('retries a confirmed rejection but never an uncertain failure', async () => {
    const { db, executions } = setup();
    const failure = (status: number) =>
      new DiscordAPIError(
        new URL('https://discord.com/api/v10/channels/1/messages'),
        new Response(null, { status }),
        undefined,
      );
    const run = vi
      .fn<DiscordCall['definition']['run']>()
      .mockRejectedValueOnce(failure(429))
      .mockResolvedValueOnce({ message_id: 'sent' })
      .mockRejectedValueOnce(failure(502));
    const call = (id: string): DiscordCall => ({
      name: 'send',
      input: {},
      call: id,
      definition: { write: true, run },
    });
    await expect(executions.run(turn, call('fixed'))).resolves.toMatchObject({
      retryable: true,
    });
    await expect(executions.run(turn, call('fixed'))).resolves.toEqual({
      message_id: 'sent',
    });
    const uncertain = await executions.run(turn, call('other'));
    expect(uncertain).not.toHaveProperty('retryable');
    await expect(executions.run(turn, call('other'))).resolves.toEqual(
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
        throw new DiscordAPIError(
          new URL('https://discord.com/api/v10/channels/1/messages'),
          new Response(null, { status }),
          undefined,
        );
      };
    for (const status of [429, 502]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential writes
      await executions.run(turn, {
        name: 'send',
        input: {},
        call: String(status),
        definition: { write: true, run: failing(status) },
      });
    }
    expect(db.prepare('SELECT id FROM modals').all()).toEqual([
      { id: 'm:502' },
    ]);
    db.close();
  });
});
