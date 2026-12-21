import { Lifecycle } from 'agents/lifecycle';
import { Scheduler, type Schedule } from 'agents/schedules';
import { DurableObject } from 'cloudflare:workers';
import * as z from 'zod';
import type { Env } from './env';
import { allowedChannel } from './policy';
import { conversationFor } from './routing';

const scheduledTask = z.object({
  guildId: z.string(),
  channelId: z.string(),
  creatorId: z.string(),
  sourceMessageId: z.string(),
  callId: z.string(),
  mode: z.enum(['message', 'agent']),
  content: z.string().min(1).max(1800),
});
export type ScheduledTask = z.infer<typeof scheduledTask>;

/** A separate scheduler per channel avoids sharing the conversation's alarm. */
export class ChannelScheduler extends DurableObject<Env> {
  private readonly scheduler = new Scheduler({
    callbacks: {
      deliver: async (
        payload: ScheduledTask,
        schedule: Schedule<ScheduledTask>,
      ) => {
        const conversation = await conversationFor(this.env, payload);
        await conversation.receiveScheduledTask(
          payload,
          schedule.id,
          schedule.time,
        );
      },
    },
  });
  private readonly lifecycle = Lifecycle.install(this).use(this.scheduler);

  public async create(task: ScheduledTask, at: string) {
    await this.lifecycle.start();
    const date = new Date(at);
    if (
      !allowedChannel(this.env, task.guildId, task.channelId) ||
      !Number.isFinite(date.getTime()) ||
      date.getTime() <= Date.now() ||
      date.getTime() > Date.now() + 366 * 86_400_000
    ) {
      throw new Error('Schedule must be in the next 366 days.');
    }
    if ((await this.scheduler.list()).length >= 50) {
      throw new Error('This channel has too many scheduled tasks.');
    }
    return this.scheduler.set(date, 'deliver', task, {
      idempotent: true,
      retry: { maxAttempts: 5 },
    });
  }

  public async list() {
    await this.lifecycle.start();
    return (await this.scheduler.list()).map(({ id, time, payload }) => {
      const { creatorId, mode, content } = scheduledTask.parse(payload);
      return {
        id,
        at: new Date(time * 1000).toISOString(),
        creatorId,
        mode,
        preview: content.slice(0, 300),
        truncated: content.length > 300,
      };
    });
  }

  public async cancel(id: string, userId: string) {
    await this.lifecycle.start();
    const schedule = await this.scheduler.get(id);
    if (
      !schedule ||
      scheduledTask.parse(schedule.payload).creatorId !== userId
    ) {
      return false;
    }
    return this.scheduler.cancel(id);
  }
}
