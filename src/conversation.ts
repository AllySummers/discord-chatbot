import Anthropic from '@anthropic-ai/sdk';
import { DurableObject } from 'cloudflare:workers';
import { createCmaClient } from './cma';
import type { Env } from './env';

interface Job {
  [key: string]: string | number | null;
  id: string;
  thread_id: string;
  user_id: string;
  content: string;
  phase: string;
  event_id: string | null;
  started_at: number;
  reply: string | null;
  attempts: number;
}

const POLL_MS = 5000;
const TYPING_MS = 7000;
const MAX_RUN_MS = 15 * 60 * 1000;
const MAX_TOOL_CALLS = 10;
const ERROR_REPLY =
  "Sorry, I couldn't complete that request. Please try again.";

/**
 * One object per allowed Discord channel, with one CMA session and ordered
 * work.
 */
export class Conversation extends DurableObject<Env> {
  private busy = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT NOT NULL,
        content TEXT NOT NULL, phase TEXT NOT NULL, event_id TEXT,
        started_at INTEGER NOT NULL, reply TEXT, attempts INTEGER NOT NULL DEFAULT 0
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
      const columns = ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(conversation)')
        .toArray();
      if (!columns.some((column) => column.name === 'memory_store_id')) {
        ctx.storage.sql.exec(
          'ALTER TABLE conversation ADD COLUMN memory_store_id TEXT',
        );
      }
    });
  }

  public async enqueue(
    id: string,
    threadId: string,
    userId: string,
    content: string,
  ): Promise<void> {
    if (
      !id ||
      !threadId ||
      !userId ||
      !content.trim() ||
      content.length > 8000
    ) {
      throw new Error('Invalid message');
    }
    const { sql } = this.ctx.storage;
    // Retain retry records after jobs complete, but bound their lifetime.
    sql.exec(
      'DELETE FROM tool_executions WHERE created_at < ?',
      Date.now() - 7 * 24 * 60 * 60 * 1000,
    );
    sql.exec(
      'DELETE FROM seen_messages WHERE seen_at < ?',
      Date.now() - 7 * 24 * 60 * 60 * 1000,
    );
    if (
      sql
        .exec<{ id: string }>('SELECT id FROM seen_messages WHERE id = ?', id)
        .toArray().length
    ) {
      return;
    }
    const { count } = sql
      .exec<{ count: number }>('SELECT count(*) AS count FROM jobs')
      .one();
    if (count >= 10) {
      throw new Error('Conversation queue is full');
    }
    sql.exec(
      "INSERT OR IGNORE INTO jobs (id, thread_id, user_id, content, phase, started_at) VALUES (?, ?, ?, ?, 'queued', ?)",
      id,
      threadId,
      userId,
      content,
      Date.now(),
    );
    sql.exec(
      'INSERT OR IGNORE INTO seen_messages (id, seen_at) VALUES (?, ?)',
      id,
      Date.now(),
    );
    if (!(await this.ctx.storage.getAlarm())) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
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
          this.saveReply(job.id, ERROR_REPLY);
        }
      } else if (job?.phase === 'waiting') {
        await this.checkReply(job, sessionId);
      }
      return true;
    } finally {
      try {
        if (this.nextJob()?.phase === 'reply') {
          await this.ctx.storage.setAlarm(Date.now());
        } else {
          await this.scheduleNext();
        }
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
    | { session_id: string; memory_store_id: string | null }
    | undefined {
    const [session] = this.ctx.storage.sql
      .exec<{ session_id: string; memory_store_id: string | null }>(
        'SELECT session_id, memory_store_id FROM conversation WHERE id = 1',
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
      this.env.ANTHROPIC_WEBHOOK_SIGNING_KEY && job.phase === 'waiting'
        ? Math.max(now, Math.min(now + TYPING_MS, job.started_at + MAX_RUN_MS))
        : now + POLL_MS;
    await this.ctx.storage.setAlarm(when);
  }

  private async showTyping(threadId: string): Promise<void> {
    try {
      await this.env.INGRESS.getByName('default').startTyping(threadId);
    } catch {
      console.warn('discord: failed to show typing indicator');
    }
  }

  private processNext = async (): Promise<void> => {
    const { sql } = this.ctx.storage;
    const job = this.nextJob();
    if (!job) {
      return;
    }
    const client = new Anthropic({
      apiKey: this.env.ANTHROPIC_API_KEY,
      maxRetries: 0,
    });
    const cma = createCmaClient(client, {
      agentId: this.env.CMA_AGENT_ID,
      environmentId: this.env.CMA_ENVIRONMENT_ID,
      memoryStoreId: this.env.CMA_MEMORY_STORE_ID,
      maxCostCents: 25,
    });

    if (job.phase === 'reply') {
      try {
        await this.env.INGRESS.getByName('default').postReply(
          job.thread_id,
          job.id,
          job.reply ?? ERROR_REPLY,
        );
        sql.exec('DELETE FROM jobs WHERE id = ?', job.id);
      } catch {
        sql.exec(
          'UPDATE jobs SET attempts = attempts + 1 WHERE id = ?',
          job.id,
        );
        if (job.attempts >= 2) {
          console.error('cma: failed to post reply');
          sql.exec('DELETE FROM jobs WHERE id = ?', job.id);
        }
      }
      return;
    }

    // An interrupted API submission has an ambiguous outcome. Avoid submitting twice.
    if (job.phase === 'creating' || job.phase === 'submitting') {
      sql.exec('DELETE FROM conversation');
      sql.exec(
        "UPDATE jobs SET phase = 'reply', reply = ? WHERE id = ?",
        ERROR_REPLY,
        job.id,
      );
      return;
    }

    const currentSession = this.currentSession();
    let sessionId: string | undefined = currentSession?.session_id;
    if (job.phase === 'queued') {
      await this.showTyping(job.thread_id);
      if (
        sessionId &&
        currentSession?.memory_store_id !== this.env.CMA_MEMORY_STORE_ID
      ) {
        sql.exec('DELETE FROM conversation');
        sessionId = undefined;
      }
      if (!sessionId) {
        sql.exec("UPDATE jobs SET phase = 'creating' WHERE id = ?", job.id);
        const session = await cma.createSession();
        sessionId = session.id;
        sql.exec(
          'INSERT OR REPLACE INTO conversation (id, session_id, memory_store_id) VALUES (1, ?, ?)',
          sessionId,
          this.env.CMA_MEMORY_STORE_ID,
        );
      }
      sql.exec(
        "UPDATE jobs SET phase = 'submitting', started_at = ? WHERE id = ?",
        Date.now(),
        job.id,
      );
      const sent = await cma.sendMessage(sessionId, job.user_id, job.content);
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
      this.saveReply(job.id, ERROR_REPLY);
      return;
    }
    const expired = Date.now() >= job.started_at + MAX_RUN_MS;
    if (expired || !this.env.ANTHROPIC_WEBHOOK_SIGNING_KEY) {
      try {
        if (await this.checkReply(job, sessionId)) {
          return;
        }
      } catch (error) {
        if (!expired) {
          throw error;
        }
        console.error('cma: final reply check failed');
      }
    }
    if (expired) {
      sql.exec('DELETE FROM conversation');
      this.saveReply(job.id, ERROR_REPLY);
      return;
    }
    await this.showTyping(job.thread_id);
  };

  private async checkReply(job: Job, sessionId: string): Promise<boolean> {
    try {
      return await this.readReply(job, sessionId);
    } catch (error) {
      if (!(error instanceof Anthropic.NotFoundError)) {
        throw error;
      }
      this.ctx.storage.sql.exec('DELETE FROM conversation');
      this.saveReply(job.id, ERROR_REPLY);
      return true;
    }
  }

  private async readReply(job: Job, sessionId: string): Promise<boolean> {
    const client = new Anthropic({
      apiKey: this.env.ANTHROPIC_API_KEY,
      maxRetries: 0,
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
    const turn = events.slice(0, marker).reverse();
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
            if (execution) {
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
                // oxlint-disable-next-line eslint/no-await-in-loop
                result = await this.env.INGRESS.getByName(
                  'default',
                ).runDiscordTool(job.thread_id, job.id, call.name, call.input);
              } catch {
                console.error('discord: tool handler RPC failed');
                result = {
                  content:
                    'The Discord tool execution has an unknown outcome and was not repeated.',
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
              console.warn('discord: tool request rejected');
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
      this.saveReply(job.id, ERROR_REPLY);
      return true;
    }
    if (final.type === 'session.status_terminated') {
      this.ctx.storage.sql.exec('DELETE FROM conversation');
    }
    const text =
      final.type === 'session.status_idle' &&
      final.stop_reason.type === 'end_turn'
        ? turn
            .slice(0, finish)
            .flatMap((event) =>
              event.type === 'agent.message'
                ? event.content
                    .filter((block) => block.type === 'text')
                    .map((block) => block.text)
                : [],
            )
            .join('\n')
            .trim()
        : '';
    const reply = text
      ? text.replaceAll('@', '@\u200B').slice(0, 1800)
      : ERROR_REPLY;
    this.saveReply(job.id, reply);
    return true;
  }

  private saveReply(jobId: string, reply: string): void {
    this.ctx.storage.sql.exec(
      "UPDATE jobs SET phase = 'reply', reply = ? WHERE id = ?",
      reply,
      jobId,
    );
  }
}
