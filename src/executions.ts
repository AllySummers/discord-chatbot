import { DiscordAPIError } from '@discordkit/client';
import * as z from 'zod';
import { describeDiscordRestError } from './discord-rest';
import type { ToolContext, DiscordCall } from './discord-tools';
import { configureDiscord, DiscordToolError } from './discordkit-rest';
import type { Env } from './env';
import { channelIds, readableChannels, snowflake } from './policy';

// Buttons on older messages stop opening their modal after this.
const MODAL_DEFINITION_MS = 30 * 86_400_000;
const MAX_CALLS = 20;
const MAX_WRITES = 6;
const id = z.string().refine(snowflake);
export const turnMetadata = z.object({
  eventId: z.string().min(1),
  guildId: id,
  channelId: id,
  requesterId: id,
  triggeringMessage: id,
  interactionMessageId: id.optional(),
  scheduled: z.boolean(),
  memoryRequest: z.boolean(),
  deadline: z.int(),
});
export type DiscordTurn = z.infer<typeof turnMetadata>;

/** Only application side effects live here. Think owns the queue and transcript. */
export class Executions {
  private writes = Promise.resolve();
  // The turn that has shown typing and not sent anything since.
  private typingFor?: string;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Env,
    private readonly host: Pick<
      ToolContext,
      'schedules' | 'createMemeboatMeme' | 'readFile' | 'saveAttachments'
    >,
  ) {
    configureDiscord(env.DISCORD_BOT_TOKEN);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS discord_calls (
      event TEXT NOT NULL, call TEXT NOT NULL, name TEXT NOT NULL,
      is_write INTEGER NOT NULL, result TEXT, created INTEGER NOT NULL,
      PRIMARY KEY (event, call)
    )`);
    // Modal definitions (`m:`) and openings (`s:`); expired rows are cleaned hourly.
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS modals (
      id TEXT PRIMARY KEY, call TEXT, data TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
    storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS modals_expires ON modals(expires)',
    );
    storage.sql.exec('CREATE INDEX IF NOT EXISTS modals_call ON modals(call)');
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS participation (
      id INTEGER PRIMARY KEY, last_write INTEGER NOT NULL
    )`);
  }

  public lastWrite() {
    return this.storage.sql
      .exec<{ last_write: number }>(
        'SELECT last_write FROM participation WHERE id = 1',
      )
      .toArray()[0]?.last_write;
  }

  public async run(
    turn: DiscordTurn,
    { name, input, call, signal, definition }: DiscordCall,
    recovering = false,
  ): Promise<unknown> {
    const { eventId, guildId, channelId } = turn;
    const { sql } = this.storage;
    const write = definition.write === true;
    const callId = `${eventId}:${call}`;
    if (!call || call.length > 512) {
      throw new Error('Invalid tool call ID.');
    }
    // No await between checking quotas and reserving a call. Sibling tool
    // executions can overlap; a NULL result is never permission to retry.
    const [previous] = sql
      .exec<{ name: string; result: string | null }>(
        'SELECT name, result FROM discord_calls WHERE event = ? AND call = ?',
        eventId,
        call,
      )
      .toArray();
    if (previous) {
      if (previous.name !== name || !previous.result) {
        throw new Error(
          'Previous call has an unknown outcome. Do not repeat it.',
        );
      }
      const saved = JSON.parse(previous.result);
      if (saved?.retryable !== true) {
        return saved;
      }
    }
    // Each send uses up one typing call. Refuse before reserving the call, so it
    // costs no call or write budget.
    if (definition.needsTyping) {
      if (this.typingFor !== eventId) {
        return {
          error:
            'Nothing was sent. Call discord_start_typing before each send, then make this call again.',
        };
      }
      this.typingFor = undefined;
    } else if (name === 'discord_start_typing') {
      this.typingFor = eventId;
    }
    const budget = sql
      .exec<{ calls: number; writes: number }>(
        'SELECT count(*) AS calls, total(is_write) AS writes FROM discord_calls WHERE event = ?',
        eventId,
      )
      .one();
    // A retry reuses its reserved row, so it does not count against the budget again.
    if (
      !previous &&
      (budget.calls >= MAX_CALLS || (write && budget.writes >= MAX_WRITES))
    ) {
      throw new Error('Discord tool budget exhausted.');
    }
    if (write && recovering && budget.writes) {
      throw new Error(
        'No new writes after recovering a turn with prior writes.',
      );
    }
    if (previous) {
      sql.exec(
        'UPDATE discord_calls SET result = NULL WHERE event = ? AND call = ?',
        eventId,
        call,
      );
    } else {
      sql.exec(
        'INSERT INTO discord_calls VALUES (?, ?, ?, ?, NULL, ?)',
        eventId,
        call,
        name,
        Number(write),
        Date.now(),
      );
    }

    const lock = write ? Promise.withResolvers<undefined>() : undefined;
    if (lock) {
      const pending = this.writes;
      this.writes = lock.promise;
      await pending;
    }
    try {
      let result: unknown;
      try {
        const ensureActive = () => {
          if (signal?.aborted || Date.now() >= turn.deadline) {
            throw new DiscordToolError('Turn expired.');
          }
        };
        ensureActive();
        const context: ToolContext = {
          ensureActive,
          allowedChannels: channelIds(this.env.DISCORD_CHANNEL_IDS),
          guildId,
          currentChannel: channelId,
          readableChannels: readableChannels(this.env, channelId),
          botId: this.env.DISCORD_APPLICATION_ID,
          userId: turn.requesterId,
          triggeringMessage: turn.triggeringMessage,
          scheduled: turn.scheduled,
          callId,
          saveModal: async (key, modal) => {
            sql.exec(
              'INSERT INTO modals VALUES (?, ?, ?, ?)',
              `m:${key}`,
              callId,
              JSON.stringify(modal),
              Date.now() + MODAL_DEFINITION_MS,
            );
          },
          ...this.host,
        };
        result = await definition.run(context, input);
        if (write) {
          sql.exec(
            'INSERT OR REPLACE INTO participation VALUES (1, ?)',
            Date.now(),
          );
        }
      } catch (error) {
        console.warn('discord: tool failed', { name });
        // Discord answered 4xx, so nothing was written and the same call may run again.
        const rejected = error instanceof DiscordAPIError && error.status < 500;
        if (rejected || error instanceof DiscordToolError) {
          sql.exec('DELETE FROM modals WHERE call = ?', callId);
        }
        result = {
          error:
            error instanceof DiscordToolError
              ? error.message
              : (describeDiscordRestError(error) ??
                'Call failed or outcome unknown. Do not repeat.'),
          ...(rejected && { retryable: true }),
        };
      }
      const json = JSON.stringify(result);
      const bounded =
        json && json.length <= 100_000
          ? json
          : JSON.stringify({
              error: 'Result unavailable or too large. Do not repeat writes.',
            });
      sql.exec(
        'UPDATE discord_calls SET result = ? WHERE event = ? AND call = ?',
        bounded,
        eventId,
        call,
      );
      return JSON.parse(bounded);
    } finally {
      lock?.resolve(undefined);
    }
  }
}
