import {
  bulkOverwriteGuildApplicationCommands,
  createInteractionResponse,
  editOriginalInteractionResponse,
  getCurrentUser,
  InteractionCallbackType,
} from '@discordkit/client';
import { GatewayConnection } from '@discordkit/gateway';
import { DurableObject } from 'cloudflare:workers';
import * as z from 'zod';
import { COMMANDS, SITE_COMMANDS } from './commands';
import { describeDiscordRestError } from './discord-rest';
import { configureDiscord } from './discordkit-rest';
import type { Env } from './env';
import { DEFAULT_MODEL, MODELS } from './model';
import {
  type ChannelMessage,
  guildIds,
  parseGatewayInteraction,
  parseGatewayMessage,
  parseModalSubmission,
  parseModelCommand,
  parseSiteCommand,
} from './policy';
import { conversationFor } from './routing';
import { sitesEnabled } from './site-platform';
import { runSiteCommand } from './sites';

const gatewayInfo = z.object({
  url: z.url().refine((value) => new URL(value).protocol === 'wss:'),
  session_start_limit: z.object({
    remaining: z.number().int().nonnegative(),
    reset_after: z.number().nonnegative(),
  }),
});
const WATCHDOG_MS = 60_000;
const sessionSchema = z.object({
  sessionId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  resumeUrl: z.url().refine((value) => new URL(value).protocol === 'wss:'),
});

const modelList = MODELS.map(
  (id) => `- \`${id}\`${id === DEFAULT_MODEL ? ' (default)' : ''}`,
).join('\n');

const acknowledge = (interaction: string, token: string) =>
  createInteractionResponse(
    {
      interaction,
      token,
      body: { type: InteractionCallbackType.DEFERRED_UPDATE_MESSAGE },
    },
    { anonymous: true },
  );

/** One socket per bot. The alarm restores the connection after object restart. */
export class DiscordkitGateway extends DurableObject<Env> {
  private connection: GatewayConnection | null = null;
  private enabled = false;
  private starting = false;
  private sessionWrites: Promise<void> = Promise.resolve();
  private fatalWrite: Promise<void> = Promise.resolve();

  public async start(): Promise<{ status: string }> {
    await this.fatalWrite;
    this.enabled = true;
    await this.ctx.storage.put('enabled', true);
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    await this.open();
    return this.status();
  }

  public async stop(): Promise<{ status: string }> {
    this.enabled = false;
    await this.ctx.storage.put('enabled', false);
    await this.ctx.storage.deleteAlarm();
    this.connection?.close();
    this.connection = null;
    await this.sessionWrites;
    await this.ctx.storage.delete('session');
    return this.status();
  }

  public async status(): Promise<{ status: string }> {
    const enabled =
      this.enabled || (await this.ctx.storage.get<boolean>('enabled')) === true;
    return {
      status: this.connection?.state ?? (enabled ? 'waiting' : 'stopped'),
    };
  }

  public async alarm(): Promise<void> {
    this.enabled = (await this.ctx.storage.get<boolean>('enabled')) === true;
    if (!this.enabled) {
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    await this.open();
  }

  private async open(): Promise<void> {
    if (this.starting || this.connection || !this.enabled) {
      return;
    }
    this.starting = true;
    try {
      configureDiscord(this.env.DISCORD_BOT_TOKEN);
      const bot = await getCurrentUser();
      if (bot.id !== this.env.DISCORD_APPLICATION_ID || !bot.bot) {
        await this.stop();
        console.error('discord-gateway: bot identity mismatch');
        return;
      }
      const response = await fetch('https://discord.com/api/v10/gateway/bot', {
        headers: {
          Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}`,
          'User-Agent':
            'DiscordBot (https://github.com/AllySummers/discord-chatbot, 0.0.0)',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        throw new Error('Gateway metadata request failed');
      }
      const info = gatewayInfo.parse(await response.json());
      if (!this.enabled) {
        return;
      }
      const saved = sessionSchema.safeParse(
        await this.ctx.storage.get('session'),
      );
      if (!this.enabled) {
        return;
      }
      if (!saved.success && info.session_start_limit.remaining === 0) {
        await this.ctx.storage.setAlarm(
          Date.now() +
            Math.max(info.session_start_limit.reset_after, WATCHDOG_MS),
        );
        return;
      }
      let { remaining } = info.session_start_limit;
      const resetAt = Date.now() + info.session_start_limit.reset_after;
      let identifyDeferred = false;
      const connection = new GatewayConnection({
        token: this.env.DISCORD_BOT_TOKEN,
        intents: ['GUILDS', 'GUILD_MESSAGES', 'MESSAGE_CONTENT'],
        url: info.url,
        ...(saved.success ? { resumeSession: saved.data } : {}),
        beforeIdentify: () => {
          if (remaining > 0) {
            remaining -= 1;
            return true;
          }
          identifyDeferred = true;
          this.ctx.waitUntil(
            this.ctx.storage.setAlarm(
              Math.max(resetAt, Date.now() + WATCHDOG_MS),
            ),
          );
          return false;
        },
        onSessionChange: (snapshot) => {
          this.sessionWrites = this.sessionWrites
            // oxlint-disable-next-line promise/always-return -- storage writes return no value
            .then(async () => {
              await (snapshot
                ? this.ctx.storage.put('session', snapshot)
                : this.ctx.storage.delete('session'));
            })
            .catch(() =>
              console.error('discord-gateway: session storage failed'),
            );
          this.ctx.waitUntil(this.sessionWrites);
        },
      });
      connection.onDispatch(({ type, data }) => {
        // Each parser rejects the event types it does not handle.
        const event = { type: `GATEWAY_${type}`, data };
        const command = parseModelCommand(event, this.env);
        if (command) {
          this.ctx.waitUntil(this.handleModelCommand(command));
          return;
        }
        const site =
          sitesEnabled(this.env) && parseSiteCommand(event, this.env);
        if (site) {
          this.ctx.waitUntil(this.handleSiteCommand(site));
          return;
        }
        const submission = parseModalSubmission(event, this.env);
        if (submission) {
          this.ctx.waitUntil(this.handleModalSubmission(submission));
          return;
        }
        const interaction = parseGatewayInteraction(event, this.env);
        if (interaction) {
          this.ctx.waitUntil(this.handleInteraction(interaction));
          return;
        }
        const message = parseGatewayMessage(event, this.env);
        if (message) {
          this.ctx.waitUntil(this.deliver(message));
        }
      });
      connection.onStateChange((state) => {
        if (state === 'closed' && this.enabled) {
          this.connection = null;
          if (!identifyDeferred) {
            this.enabled = false;
            this.fatalWrite = this.disableAfterFatal();
            this.ctx.waitUntil(this.fatalWrite);
          }
        }
      });
      connection.onError(() =>
        console.error('discord-gateway: fatal protocol error'),
      );
      this.connection = connection;
      connection.connect();
      this.ctx.waitUntil(this.registerCommands());
    } catch {
      console.error('discord-gateway: connection attempt failed');
      this.connection = null;
    } finally {
      this.starting = false;
    }
  }

  /** Runs on every connection, so a deploy updates the commands by itself. */
  private async registerCommands(): Promise<void> {
    const body = sitesEnabled(this.env)
      ? [...COMMANDS, ...SITE_COMMANDS]
      : COMMANDS;
    await Promise.all(
      guildIds(this.env).map(async (guild) => {
        try {
          await bulkOverwriteGuildApplicationCommands({
            application: this.env.DISCORD_APPLICATION_ID,
            guild,
            body,
          });
        } catch (error) {
          console.error('discord-gateway: command registration failed', {
            guild,
            reason: describeDiscordRestError(error),
          });
        }
      }),
    );
  }

  private async handleModelCommand({
    message,
    token,
    choice,
  }: NonNullable<ReturnType<typeof parseModelCommand>>): Promise<void> {
    try {
      const conversation = await conversationFor(this.env, message);
      const content =
        choice === undefined
          ? `This conversation uses \`${await conversation.currentModel()}\`. Available models:\n${modelList}`
          : `This conversation will use \`${await conversation.selectModel(
              choice === 'default' ? undefined : choice,
            )}\` from the next reply.`;
      await createInteractionResponse(
        {
          interaction: message.id,
          token,
          body: {
            type: InteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content },
          },
        },
        { anonymous: true },
      );
    } catch (error) {
      console.error('discord-gateway: model command failed', {
        reason: describeDiscordRestError(error),
      });
    }
  }

  /**
   * Runs in this object because there is only one, so its storage can hold the
   * limits for every server.
   */
  private async handleSiteCommand({
    message,
    token,
    command,
  }: NonNullable<ReturnType<typeof parseSiteCommand>>): Promise<void> {
    try {
      // Discord wants an answer within 3 seconds, and a site takes longer.
      await createInteractionResponse(
        {
          interaction: message.id,
          token,
          body: {
            type: InteractionCallbackType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          },
        },
        { anonymous: true },
      );
      const content = await runSiteCommand(
        {
          env: this.env,
          kv: this.ctx.storage.kv,
          userId: message.author.id,
        },
        command,
      );
      await editOriginalInteractionResponse(
        {
          application: this.env.DISCORD_APPLICATION_ID,
          token,
          body: { content },
        },
        { anonymous: true },
      );
    } catch (error) {
      console.error('discord-gateway: site command failed', {
        reason: describeDiscordRestError(error),
      });
    }
  }

  private async handleInteraction(
    interaction: NonNullable<ReturnType<typeof parseGatewayInteraction>>,
  ): Promise<void> {
    try {
      const action = interaction.message.interaction?.component;
      if (action?.startsWith('m:')) {
        const conversation = await conversationFor(
          this.env,
          interaction.message,
        );
        const modal = await conversation.openModal(
          action.slice(2),
          interaction.message.author.id,
          interaction.message.interactionMessageId ?? '',
        );
        if (!modal) {
          throw new Error('Modal not found');
        }
        await createInteractionResponse(
          {
            interaction: interaction.message.id,
            token: interaction.token,
            body: { type: InteractionCallbackType.MODAL, data: modal as never },
          },
          { anonymous: true },
        );
        return;
      }
      await acknowledge(interaction.message.id, interaction.token);
      await this.deliver(interaction.message);
    } catch {
      console.error('discord-gateway: interaction acknowledgement failed');
    }
  }

  private async handleModalSubmission(
    submission: NonNullable<ReturnType<typeof parseModalSubmission>>,
  ): Promise<void> {
    try {
      const conversation = await conversationFor(this.env, submission.message);
      const source = await conversation.modalSubmission(
        submission.submission,
        submission.message.author.id,
      );
      if (!source) {
        throw new Error('Unknown modal submission');
      }
      submission.message.interactionMessageId = source.sourceMessageId;
      submission.message.interaction = {
        ...submission.message.interaction,
        component: source.action,
        source_message_id: source.sourceMessageId,
      };
      await acknowledge(submission.message.id, submission.token);
      await this.deliver(submission.message);
    } catch {
      console.error('discord-gateway: modal submission failed');
    }
  }

  private async disableAfterFatal(): Promise<void> {
    await this.ctx.storage.put('enabled', false);
    await this.ctx.storage.deleteAlarm();
  }

  private async deliver(message: ChannelMessage): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- retry a failed handoff
        const conversation = await conversationFor(this.env, message);
        // oxlint-disable-next-line eslint/no-await-in-loop -- retry a failed handoff
        await conversation.receiveGatewayMessage(message);
        return;
      } catch {
        console.error('discord-gateway: message handoff failed', {
          attempt: attempt + 1,
        });
      }
    }
  }
}
