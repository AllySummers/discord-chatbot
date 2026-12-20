import { Lifecycle } from 'agents/lifecycle';
import { Scheduler, type Schedule } from 'agents/schedules';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

export interface ScheduledTask {
  guildId: string;
  channelId: string;
  creatorId: string;
  sourceMessageId: string;
  callId: string;
  mode: 'message' | 'agent';
  content: string;
}

/** A separate scheduler per channel avoids sharing the conversation's alarm. */
export class ChannelScheduler extends DurableObject<Env> {
  private readonly scheduler = new Scheduler({
    callbacks: {
      deliver: async (
        payload: ScheduledTask,
        schedule: Schedule<ScheduledTask>,
      ) => {
        await this.env.CONVERSATIONS.getByName(
          `${payload.guildId}:${payload.channelId}`,
        ).receiveScheduledTask(payload, schedule.id, schedule.time);
      },
    },
  });
  private readonly lifecycle = Lifecycle.install(this).use(this.scheduler);

  public async create(task: ScheduledTask, at: string) {
    await this.lifecycle.start();
    const date = new Date(at);
    if (
      task.guildId !== this.env.DISCORD_GUILD_ID ||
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
    return this.scheduler.list();
  }

  public async cancel(id: string, userId: string) {
    await this.lifecycle.start();
    const schedule = await this.scheduler.get(id);
    if (!schedule || (schedule.payload as ScheduledTask).creatorId !== userId) {
      return false;
    }
    return this.scheduler.cancel(id);
  }
}
