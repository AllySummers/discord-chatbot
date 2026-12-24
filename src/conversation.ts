import Anthropic, { NotFoundError } from '@anthropic-ai/sdk';
import { DurableObject } from 'cloudflare:workers';
import { createCmaClient } from './cma';
import type { StoredModal } from './components';
import { downloadSessionOutputs } from './discord-attachments';
import { describeDiscordRestError } from './discord-rest';
import { isDiscordWrite, runDiscordTool } from './discord-tools';
import { Discord, DiscordToolError } from './discordkit-rest';
import type { Env } from './env';
import { channelIds, type ChannelMessage } from './policy';
import type { ScheduledTask } from './scheduling';

interface Job {
  [key: string]: string | number | null;
  id: string;
  channel_id: string;
  user_id: string;
  content: string;
  phase: string;
  event_id: string | null;
  started_at: number;
  typing_active: number;
  fallback_stage: number;
  trigger_message: string | null;
}

const MAX_RUN_MS = 15 * 60 * 1000;
const FALLBACK_CHECKS = [3 * 60_000, 10 * 60_000] as const;
const MAX_TOOL_CALLS = 10;
const MAX_WRITES = 3;
const EXPLICIT_WINDOW = 60_000;
const AMBIENT_COOLDOWN = 60_000;
const RECENT_WINDOW = 10 * 60_000;
const DAY = 86_400_000;
const BATCH_DELAY = 2000;

/** One object per Discord channel, with one CMA session and ordered work. */
export class Conversation extends DurableObject<Env> {
  private readonly discord = new Discord(this.env.DISCORD_BOT_TOKEN);
  private busy = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
        content TEXT NOT NULL, phase TEXT NOT NULL, event_id TEXT,
        started_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS conversation (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, memory_store_id TEXT)',
      );
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS tool_executions (id TEXT PRIMARY KEY, result TEXT, created_at INTEGER NOT NULL)',
      );
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS seen_messages (id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)',
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS recent_messages (
        id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, message TEXT NOT NULL
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS admissions (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, received_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS scheduled_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL)',
      );
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS participation (id INTEGER PRIMARY KEY, last_write INTEGER NOT NULL)',
      );
      const columns = ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(conversation)')
        .toArray();
      if (!columns.some((column) => column.name === 'memory_store_id')) {
        ctx.storage.sql.exec(
          'ALTER TABLE conversation ADD COLUMN memory_store_id TEXT',
        );
      }
      if (!columns.some((column) => column.name === 'agent_revision')) {
        ctx.storage.sql.exec(
          'ALTER TABLE conversation ADD COLUMN agent_revision TEXT',
        );
      }
      const jobColumns = ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(jobs)')
        .toArray();
      if (jobColumns.some(({ name }) => name === 'thread_id')) {
        // Legacy jobs use SDK thread IDs and may contain implicit output.
        ctx.storage.sql.exec('DELETE FROM jobs');
        ctx.storage.sql.exec(
          'ALTER TABLE jobs RENAME COLUMN thread_id TO channel_id',
        );
      }
      if (!jobColumns.some(({ name }) => name === 'typing_active')) {
        ctx.storage.sql.exec(
          'ALTER TABLE jobs ADD COLUMN typing_active INTEGER NOT NULL DEFAULT 0',
        );
      }
      if (!jobColumns.some(({ name }) => name === 'trigger_message')) {
        ctx.storage.sql.exec(
          'ALTER TABLE jobs ADD COLUMN trigger_message TEXT',
        );
      }
      if (!jobColumns.some(({ name }) => name === 'fallback_stage')) {
        ctx.storage.sql.exec(
          'ALTER TABLE jobs ADD COLUMN fallback_stage INTEGER NOT NULL DEFAULT 0',
        );
      }
    });
  }

  public async openModal(
    id: string,
    userId: string,
    sourceMessageId: string,
  ): Promise<StoredModal | undefined> {
    const modal = await this.ctx.storage.get<StoredModal>(`modal:${id}`);
    if (!modal) {
      return undefined;
    }
    const submission = crypto.randomUUID();
    await this.ctx.storage.put(`modal-submission:${submission}`, {
      userId,
      sourceMessageId,
      action: modal.custom_id.slice(4),
      expires: Date.now() + 15 * 60_000,
    });
    return { ...modal, custom_id: `cma:s:${submission}` };
  }

  public async modalSubmission(
    id: string,
    userId: string,
  ): Promise<{ sourceMessageId: string; action: string } | undefined> {
    const key = `modal-submission:${id}`;
    const value = await this.ctx.storage.get<{
      userId: string;
      sourceMessageId: string;
      action: string;
      expires: number;
    }>(key);
    if (!value || value.userId !== userId || value.expires < Date.now()) {
      return undefined;
    }
    return { sourceMessageId: value.sourceMessageId, action: value.action };
  }

  public async receiveScheduledTask(
    task: ScheduledTask,
    scheduleId: string,
    scheduledTime: number,
  ): Promise<void> {
    const snowflake = /^\d{17,20}$/;
    if (
      task.guildId !== this.env.DISCORD_GUILD_ID ||
      ![task.channelId, task.creatorId, task.sourceMessageId].every((id) =>
        snowflake.test(id),
      ) ||
      !scheduleId ||
      !Number.isFinite(scheduledTime) ||
      !task.content ||
      !['message', 'agent'].includes(task.mode)
    ) {
      throw new Error('Invalid scheduled task');
    }
    const id = `schedule:${scheduleId}:${scheduledTime}`;
    const { sql } = this.ctx.storage;
    if (
      sql.exec('SELECT id FROM scheduled_receipts WHERE id = ?', id).toArray()
        .length
    ) {
      return;
    }
    const queued = sql
      .exec<{ count: number }>('SELECT count(*) AS count FROM jobs')
      .one().count;
    if (queued >= 100) {
      throw new Error('Conversation queue is full');
    }
    const now = Date.now();
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now + 1000) {
      await this.ctx.storage.setAlarm(now + 1000);
    }
    const message: ChannelMessage = {
      id,
      guildId: task.guildId,
      channelId: task.channelId,
      author: { id: task.creatorId, name: 'Scheduled task creator' },
      text: task.content,
      timestamp: new Date(now).toISOString(),
      mentions: [],
      reply: null,
      explicit: true,
      scheduled: {
        scheduleId,
        dueAt: new Date(scheduledTime * 1000).toISOString(),
        mode: task.mode,
      },
    };
    sql.exec('INSERT INTO scheduled_receipts VALUES (?, ?)', id, now);
    sql.exec(
      'INSERT INTO jobs (id, channel_id, user_id, content, phase, started_at, trigger_message) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      task.channelId,
      task.creatorId,
      JSON.stringify(message),
      task.mode === 'message' ? 'scheduled_message' : 'queued',
      now,
      task.sourceMessageId,
    );
  }

  public async receiveGatewayMessage(message: ChannelMessage): Promise<void> {
    if (message.guildId !== this.env.DISCORD_GUILD_ID) {
      return;
    }
    await this.accept(message);
  }

  public async accept(message: ChannelMessage): Promise<void> {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    if (message.guildId !== this.env.DISCORD_GUILD_ID) {
      return;
    }
    const ambient = !message.explicit;
    const eligible =
      !ambient ||
      channelIds(this.env.DISCORD_AMBIENT_CHANNEL_IDS).includes(
        message.channelId,
      );
    // The alarm must survive before an accepted job is recorded, so a failed
    // RPC can be retried without leaving a deduplicated job asleep forever.
    const scheduled = eligible ? await this.ctx.storage.getAlarm() : null;
    const desired = now + (ambient ? BATCH_DELAY : 1000);
    if (eligible && (scheduled === null || scheduled > desired)) {
      await this.ctx.storage.setAlarm(desired);
    }
    sql.exec('DELETE FROM seen_messages WHERE seen_at < ?', now - 7 * DAY);
    if (
      sql
        .exec('SELECT id FROM seen_messages WHERE id = ?', message.id)
        .toArray().length
    ) {
      return;
    }
    sql.exec('INSERT INTO seen_messages VALUES (?, ?)', message.id, now);
    this.recordRecent(message, now);
    if (
      ambient &&
      !channelIds(this.env.DISCORD_AMBIENT_CHANNEL_IDS).includes(
        message.channelId,
      )
    ) {
      return;
    }
    sql.exec('DELETE FROM admissions WHERE received_at <= ?', now - DAY);
    const kind = ambient ? 'ambient' : 'explicit';
    const window = ambient ? AMBIENT_COOLDOWN : EXPLICIT_WINDOW;
    const recent = sql
      .exec<{ count: number }>(
        'SELECT count(*) AS count FROM admissions WHERE kind = ? AND received_at > ?',
        kind,
        now - window,
      )
      .one().count;
    const daily = sql
      .exec<{ count: number }>(
        'SELECT count(*) AS count FROM admissions WHERE kind = ?',
        kind,
      )
      .one().count;
    const queued = sql
      .exec<{ count: number }>('SELECT count(*) AS count FROM jobs')
      .one().count;
    if (
      recent >= (ambient ? 1 : 6) ||
      daily >= (ambient ? 30 : 300) ||
      queued >= (ambient ? 1 : 10)
    ) {
      console.info('discord: skipped message', {
        reason: 'admission limit',
        kind,
      });
      return;
    }
    sql.exec('INSERT INTO admissions VALUES (?, ?, ?)', message.id, kind, now);
    sql.exec('DELETE FROM tool_executions WHERE created_at < ?', now - 7 * DAY);
    sql.exec(
      'INSERT INTO jobs (id, channel_id, user_id, content, phase, started_at, trigger_message) VALUES (?, ?, ?, ?, ?, ?, ?)',
      message.id,
      message.channelId,
      message.author.id,
      JSON.stringify(message),
      ambient ? 'ambient' : 'queued',
      now,
      message.interactionMessageId ?? message.id,
    );
  }

  private recordRecent(message: ChannelMessage, now: number): void {
    const { sql } = this.ctx.storage;
    sql.exec(
      'DELETE FROM recent_messages WHERE received_at < ?',
      now - RECENT_WINDOW,
    );
    sql.exec(
      'INSERT OR IGNORE INTO recent_messages VALUES (?, ?, ?)',
      message.id,
      now,
      JSON.stringify(message),
    );
    sql.exec(
      'DELETE FROM recent_messages WHERE id IN (SELECT id FROM recent_messages ORDER BY rowid DESC LIMIT -1 OFFSET 20)',
    );
  }

  public async alarm(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      await this.processNext();
    } catch {
      console.error('cma: conversation processing failed');
    } finally {
      try {
        await this.scheduleNext();
      } finally {
        this.busy = false;
      }
    }
  }

  public async onSessionEvent(
    sessionId: string,
    deleted: boolean,
  ): Promise<boolean> {
    if (this.currentSession()?.session_id !== sessionId) {
      return true;
    }
    if (this.busy) {
      return false;
    }
    this.busy = true;
    try {
      const job = this.nextJob();
      if (deleted) {
        this.ctx.storage.sql.exec('DELETE FROM conversation');
        if (job?.phase === 'waiting') {
          this.finish(job.id);
        }
      } else if (job?.phase === 'waiting') {
        await this.checkTurn(job, sessionId);
      }
      return true;
    } finally {
      try {
        await this.scheduleNext();
      } finally {
        this.busy = false;
      }
    }
  }

  private nextJob(): Job | undefined {
    const [job] = this.ctx.storage.sql
      .exec<Job>('SELECT * FROM jobs ORDER BY rowid LIMIT 1')
      .toArray();
    return job;
  }

  private currentSession():
    | {
        session_id: string;
        memory_store_id: string | null;
        agent_revision: string | null;
      }
    | undefined {
    const [session] = this.ctx.storage.sql
      .exec<{
        session_id: string;
        memory_store_id: string | null;
        agent_revision: string | null;
      }>(
        'SELECT session_id, memory_store_id, agent_revision FROM conversation WHERE id = 1',
      )
      .toArray();
    return session;
  }

  private async scheduleNext(): Promise<void> {
    const job = this.nextJob();
    if (!job) {
      return;
    }
    const now = Date.now();
    const when =
      job.phase === 'waiting'
        ? Math.min(
            job.started_at + MAX_RUN_MS,
            job.started_at +
              (FALLBACK_CHECKS[job.fallback_stage] ?? MAX_RUN_MS),
            job.typing_active ? now + 8000 : Infinity,
          )
        : job.phase === 'ambient'
          ? Math.max(now, job.started_at + BATCH_DELAY)
          : now + 1000;
    await this.ctx.storage.setAlarm(when);
  }

  private async showTyping(channel: string): Promise<void> {
    await this.discord
      .typing({ channel })
      .catch(() => console.warn('discord: typing indicator failed'));
  }

  private processNext = async (): Promise<void> => {
    const { sql } = this.ctx.storage;
    const job = this.nextJob();
    if (!job) {
      return;
    }

    if (job.phase === 'scheduled_sending') {
      // A send interrupted after it began has an unknown outcome; do not replay it.
      this.finish(job.id);
      return;
    }
    if (job.phase === 'scheduled_message') {
      const incoming = JSON.parse(job.content) as ChannelMessage;
      sql.exec(
        "UPDATE jobs SET phase = 'scheduled_sending' WHERE id = ?",
        job.id,
      );
      try {
        await runDiscordTool(
          {
            guildId: this.env.DISCORD_GUILD_ID,
            currentChannel: job.channel_id,
            triggeringMessage: job.trigger_message ?? '',
            botId: this.env.DISCORD_APPLICATION_ID,
            callId: job.id,
            scheduled: true,
          },
          'discord_send_message',
          { content: incoming.text },
        );
        sql.exec(
          'INSERT OR REPLACE INTO participation VALUES (1, ?)',
          Date.now(),
        );
      } catch {
        console.error(
          'discord: scheduled message failed or has an unknown outcome',
        );
      }
      this.finish(job.id);
      return;
    }

    if (
      job.phase === 'creating' ||
      job.phase === 'submitting' ||
      job.phase === 'classifying'
    ) {
      if (job.phase !== 'classifying') {
        sql.exec('DELETE FROM conversation');
      }
      this.finish(job.id);
      return;
    }

    const currentSession = this.currentSession();
    let sessionId: string | undefined = currentSession?.session_id;
    if (job.phase === 'queued' || job.phase === 'ambient') {
      const incoming = JSON.parse(job.content) as ChannelMessage;
      if (
        incoming.guildId !== this.env.DISCORD_GUILD_ID ||
        (!incoming.scheduled && Date.now() - job.started_at >= MAX_RUN_MS)
      ) {
        this.finish(job.id);
        return;
      }
      const ambient = job.phase === 'ambient';
      if (ambient && Date.now() < job.started_at + BATCH_DELAY) {
        return;
      }
      const recent = sql
        .exec<{ message: string }>(
          'SELECT message FROM recent_messages WHERE id != ? AND received_at >= ? ORDER BY rowid DESC LIMIT 4',
          job.id,
          Date.now() - RECENT_WINDOW,
        )
        .toArray()
        .toReversed()
        .map(({ message }) => {
          const entry = JSON.parse(message) as ChannelMessage;
          return {
            ...entry,
            attachments: undefined,
            text: entry.text.slice(0, 300),
            mentions: entry.mentions.slice(0, 4),
            reply: entry.reply && { ...entry.reply, text: '' },
          };
        });
      const last = sql
        .exec<{ last_write: number }>(
          'SELECT last_write FROM participation WHERE id = 1',
        )
        .toArray()[0]?.last_write;
      const context = {
        incoming: { ...incoming, attachments: undefined },
        recent,
        lastParticipation: last ? new Date(last).toISOString() : null,
      };
      while (recent.length && JSON.stringify(context).length > 16_000) {
        recent.shift();
      }
      if (
        ambient &&
        (!channelIds(this.env.DISCORD_AMBIENT_CHANNEL_IDS).includes(
          incoming.channelId,
        ) ||
          (last && Date.now() - last < 2 * AMBIENT_COOLDOWN))
      ) {
        this.finish(job.id);
        return;
      }
      if (!this.env.ANTHROPIC_WEBHOOK_SIGNING_KEY) {
        console.error('cma: webhook signing key is not configured');
        this.finish(job.id);
        return;
      }
      const client = new Anthropic({
        apiKey: this.env.ANTHROPIC_API_KEY,
        maxRetries: 0,
        timeout: 15_000,
      });
      const cma = createCmaClient(client, {
        agentId: this.env.CMA_AGENT_ID,
        agentVersion: this.env.CMA_AGENT_REVISION
          ? Number(this.env.CMA_AGENT_REVISION)
          : undefined,
        environmentId: this.env.CMA_ENVIRONMENT_ID,
        memoryStoreId: this.env.CMA_MEMORY_STORE_ID,
        maxCostCents: 25,
      });

      const revision = JSON.stringify([
        3,
        this.env.CMA_AGENT_ID,
        this.env.CMA_AGENT_REVISION ?? '',
        this.env.CMA_ENVIRONMENT_ID,
      ]);
      if (
        sessionId &&
        (currentSession?.memory_store_id !== this.env.CMA_MEMORY_STORE_ID ||
          currentSession.agent_revision !== revision)
      ) {
        sql.exec('DELETE FROM conversation');
        sessionId = undefined;
      }
      if (!sessionId) {
        sql.exec("UPDATE jobs SET phase = 'creating' WHERE id = ?", job.id);
        const session = await cma.createSession();
        sessionId = session.id;
        sql.exec(
          'INSERT OR REPLACE INTO conversation (id, session_id, memory_store_id, agent_revision) VALUES (1, ?, ?, ?)',
          sessionId,
          this.env.CMA_MEMORY_STORE_ID,
          revision,
        );
      }
      // Register before sending so the first session event can be routed.
      await this.env.SESSION_ROUTES.getByName(`session:${sessionId}`).register(
        `${incoming.guildId}:${incoming.channelId}`,
      );
      sql.exec(
        "UPDATE jobs SET phase = 'submitting', started_at = ? WHERE id = ?",
        Date.now(),
        job.id,
      );
      const forwarded = await cma.forwardAttachments(
        sessionId,
        incoming.attachments ?? [],
      );
      const sent = await cma.sendMessage(
        sessionId,
        job.user_id,
        JSON.stringify({ ...context, attachments: forwarded.files }),
        forwarded.images,
      );
      const eventId = sent.data?.find(
        (event) => event.type === 'user.message',
      )?.id;
      if (!eventId) {
        throw new Error('Missing input event ID');
      }
      sql.exec(
        "UPDATE jobs SET phase = 'waiting', event_id = ?, content = '' WHERE id = ?",
        eventId,
        job.id,
      );
      return;
    }

    if (!sessionId || !job.event_id) {
      sql.exec('DELETE FROM conversation');
      this.finish(job.id);
      return;
    }
    if (Date.now() < job.started_at + MAX_RUN_MS) {
      const fallback = FALLBACK_CHECKS[job.fallback_stage];
      if (fallback !== undefined && Date.now() >= job.started_at + fallback) {
        sql.exec(
          'UPDATE jobs SET fallback_stage = fallback_stage + 1 WHERE id = ?',
          job.id,
        );
        try {
          if (await this.checkTurn(job, sessionId)) {
            return;
          }
        } catch {
          console.error('cma: fallback turn check failed');
        }
      }
      if (job.typing_active) {
        await this.showTyping(job.channel_id);
      }
      return;
    }
    try {
      if (await this.checkTurn(job, sessionId)) {
        return;
      }
    } catch {
      console.error('cma: final turn check failed');
    }
    sql.exec('DELETE FROM conversation');
    this.finish(job.id);
  };

  private async checkTurn(job: Job, sessionId: string): Promise<boolean> {
    try {
      return await this.readTurn(job, sessionId);
    } catch (error) {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }
      this.ctx.storage.sql.exec('DELETE FROM conversation');
      this.finish(job.id);
      return true;
    }
  }

  private async readTurn(job: Job, sessionId: string): Promise<boolean> {
    const client = new Anthropic({
      apiKey: this.env.ANTHROPIC_API_KEY,
      maxRetries: 0,
      timeout: 15_000,
    });
    const events: Anthropic.Beta.Sessions.BetaManagedAgentsSessionEvent[] = [];
    for await (const event of client.beta.sessions.events.list(sessionId, {
      order: 'desc',
      limit: 100,
    })) {
      events.push(event);
      if (event.id === job.event_id || events.length >= 300) {
        break;
      }
    }
    const marker = events.findIndex((event) => event.id === job.event_id);
    if (marker === -1) {
      return false;
    }
    const turn = events.slice(0, marker).toReversed();
    let finish = turn.length - 1;
    while (
      finish >= 0 &&
      turn[finish].type !== 'session.status_idle' &&
      turn[finish].type !== 'session.status_terminated'
    ) {
      finish -= 1;
    }
    if (finish < 0) {
      return false;
    }
    const final = turn[finish];
    if (
      final.type === 'session.status_idle' &&
      final.stop_reason.type === 'requires_action'
    ) {
      if (Date.now() < job.started_at + MAX_RUN_MS) {
        const pending = new Set(final.stop_reason.event_ids);
        for (const event of turn) {
          if (event.type === 'user.custom_tool_result') {
            pending.delete(event.custom_tool_use_id);
          }
        }
        const calls = turn.filter(
          (event) => event.type === 'agent.custom_tool_use',
        );
        const unanswered = calls.filter(
          ({ id, evaluated_permission }) =>
            pending.has(id) &&
            (evaluated_permission === undefined ||
              evaluated_permission === 'allow'),
        );
        if (
          unanswered.length === pending.size &&
          calls.length <= MAX_TOOL_CALLS
        ) {
          const writeIds = calls
            .filter(({ name }) => isDiscordWrite(name))
            .map(({ id }) => id);
          for (const call of unanswered) {
            if (Date.now() >= job.started_at + MAX_RUN_MS) {
              return false;
            }
            const { sql } = this.ctx.storage;
            const [execution] = sql
              .exec<{ result: string | null }>(
                'SELECT result FROM tool_executions WHERE id = ?',
                call.id,
              )
              .toArray();
            let result: { content: string; isError: boolean };
            if (writeIds.indexOf(call.id) >= MAX_WRITES) {
              result = {
                content: 'This turn has used its Discord write budget.',
                isError: true,
              };
            } else if (execution) {
              // A missing result means the Worker stopped during an ambiguous RPC.
              // Never replay a Discord action that may already have succeeded.
              result = execution.result
                ? (JSON.parse(execution.result) as typeof result)
                : {
                    content:
                      'The previous tool execution has an unknown outcome and was not repeated.',
                    isError: true,
                  };
            } else {
              sql.exec(
                'INSERT INTO tool_executions (id, result, created_at) VALUES (?, NULL, ?)',
                call.id,
                Date.now(),
              );
              try {
                const executionPromise =
                  call.name === 'discord_start_typing'
                    ? this.enableTyping(job, call.input)
                    : runDiscordTool(
                        {
                          guildId: this.env.DISCORD_GUILD_ID,
                          botId: this.env.DISCORD_APPLICATION_ID,
                          currentChannel: job.channel_id,
                          triggeringMessage: job.trigger_message ?? job.id,
                          callId: call.id,
                          userId: job.user_id,
                          scheduled: job.id.startsWith('schedule:'),
                          ...(call.name.startsWith('discord_schedule_') && {
                            schedules: this.env.SCHEDULES.getByName(
                              `${this.env.DISCORD_GUILD_ID}:${job.channel_id}`,
                            ),
                          }),
                          loadOutputFiles: (filenames, maxBytes) =>
                            downloadSessionOutputs(
                              client,
                              sessionId,
                              filenames,
                              maxBytes,
                            ),
                          saveModal: (id, modal) =>
                            this.ctx.storage.put(`modal:${id}`, modal),
                        },
                        call.name,
                        call.input,
                      );
                // oxlint-disable-next-line eslint/no-await-in-loop -- tool calls must remain ordered
                const value = await executionPromise;
                result = { content: JSON.stringify(value), isError: false };
                if (!result.isError && isDiscordWrite(call.name)) {
                  sql.exec(
                    'INSERT OR REPLACE INTO participation VALUES (1, ?)',
                    Date.now(),
                  );
                }
              } catch (error) {
                result = {
                  content:
                    error instanceof DiscordToolError
                      ? error.message
                      : (describeDiscordRestError(error) ??
                        'The Discord tool execution has an unknown outcome and was not repeated.'),
                  isError: true,
                };
              }
              sql.exec(
                'UPDATE tool_executions SET result = ? WHERE id = ?',
                JSON.stringify(result),
                call.id,
              );
            }
            if (result.isError) {
              console.warn('discord: tool request rejected', {
                name: call.name,
              });
            }
            // oxlint-disable-next-line eslint/no-await-in-loop
            await client.beta.sessions.events.send(sessionId, {
              events: [
                {
                  type: 'user.custom_tool_result',
                  custom_tool_use_id: call.id,
                  is_error: result.isError,
                  content: [{ type: 'text', text: result.content }],
                },
              ],
            });
          }
          return false;
        }
        console.warn('cma: unsupported tool pause or tool call limit reached');
      }
      this.ctx.storage.sql.exec('DELETE FROM conversation');
      this.finish(job.id);
      return true;
    }
    if (final.type === 'session.status_terminated') {
      this.ctx.storage.sql.exec('DELETE FROM conversation');
    }
    const usage = turn
      .filter((event) => event.type === 'span.model_request_end')
      .reduce(
        (total, event) => ({
          inputTokens: total.inputTokens + event.model_usage.input_tokens,
          outputTokens: total.outputTokens + event.model_usage.output_tokens,
        }),
        { inputTokens: 0, outputTokens: 0 },
      );
    console.info('cma: turn completed', {
      elapsedMs: Date.now() - job.started_at,
      ...usage,
    });
    this.finish(job.id);
    return true;
  }

  private finish(jobId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM jobs WHERE id = ?', jobId);
  }

  private async enableTyping(job: Job, input: unknown): Promise<unknown> {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).length
    ) {
      throw new DiscordToolError('Typing takes no arguments.');
    }
    this.ctx.storage.sql.exec(
      'UPDATE jobs SET typing_active = 1 WHERE id = ?',
      job.id,
    );
    await this.showTyping(job.channel_id);
    return { started: true };
  }
}
