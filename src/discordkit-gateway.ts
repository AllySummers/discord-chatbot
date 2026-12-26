import {
  bulkOverwriteGuildApplicationCommands,
  createInteractionResponse,
  getChannel,
  getCurrentUser,
  getCurrentUserGuilds,
  InteractionCallbackType,
} from '@discordkit/client';
import { GatewayConnection } from '@discordkit/gateway';
import { DurableObject } from 'cloudflare:workers';
import * as z from 'zod';
import { COMMANDS } from './commands';
import { describeDiscordRestError } from './discord-rest';
import { configureDiscord } from './discordkit-rest';
import type { Env } from './env';
import { DEFAULT_MODEL, MODELS } from './model';
import { hasChannelModes, loadMode, saveMode, type Mode } from './modes';
import {
  type ChannelMessage,
  guildIds,
  parseGatewayInteraction,
  parseGatewayMessage,
  parseModalSubmission,
  parseModeCommand,
  parseModelCommand,
} from './policy';
import { conversationFor } from './routing';

const gatewayInfo = z.object({
  url: z.url().refine((value) => new URL(value).protocol === 'wss:'),
  session_start_limit: z.object({
    remaining: z.number().int().nonnegative(),
    reset_after: z.number().nonnegative(),
  }),
});
const guildCreate = z.object({
  type: z.literal('GUILD_CREATE'),
  data: z.object({ id: z.string() }),
});
const guildDelete = z.object({
  type: z.literal('GUILD_DELETE'),
  data: z.object({ id: z.string(), unavailable: z.boolean().optional() }),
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

const NOT_ENABLED =
  'I am not turned on in this server. My owner can turn me on with `/server-mode`.';

const modeEffects: Record<Mode, string> = {
  off: 'I ignore everything',
  mentions: 'I answer only mentions, replies to me and my buttons',
  ambient: 'I can join in without being asked',
};

const acknowledge = (interaction: string, token: string) =>
  createInteractionResponse(
    {
      interaction,
      token,
      body: { type: InteractionCallbackType.DEFERRED_UPDATE_MESSAGE },
    },
    { anonymous: true },
  );

/** Runs a slash command and posts the text it returns. */
const answer = async (
  { message, token }: { message: ChannelMessage; token: string },
  run: () => Promise<string>,
) => {
  try {
    const content = await run();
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
    console.error('discord-gateway: slash command failed', {
      reason: describeDiscordRestError(error),
    });
  }
};

/** One socket per bot. The alarm restores the connection after object restart. */
export class DiscordkitGateway extends DurableObject<Env> {
  private connection: GatewayConnection | null = null;
  private enabled = false;
  private starting = false;
  private readonly registered = new Set<string>();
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
        // Sent when the bot joins a server, and for each one on a new session.
        const guild = guildCreate.safeParse({ type, data });
        if (guild.success) {
          this.ctx.waitUntil(this.registerCommands(guild.data.data.id));
          return;
        }
        const left = guildDelete.safeParse({ type, data });
        if (left.success) {
          const { id, unavailable } = left.data.data;
          // An outage also sends this event, but with `unavailable` set.
          if (!unavailable) {
            this.registered.delete(id);
            // Forget the owner's approval, so a new invite needs it again.
            saveMode(this.ctx.storage.kv, { guildId: id });
          }
          return;
        }
        // Each parser rejects the event types it does not handle.
        const event = { type: `GATEWAY_${type}`, data };
        const command = parseModelCommand(event, this.env);
        if (command) {
          this.ctx.waitUntil(
            answer(command, () => this.runModelCommand(command)),
          );
          return;
        }
        const modeCommand = parseModeCommand(event, this.env);
        if (modeCommand) {
          this.ctx.waitUntil(
            answer(modeCommand, () => this.runModeCommand(modeCommand)),
          );
          return;
        }
        const submission = parseModalSubmission(event, this.env);
        if (submission) {
          this.ctx.waitUntil(
            this.ifActive(submission.message, () =>
              this.handleModalSubmission(submission),
            ),
          );
          return;
        }
        const interaction = parseGatewayInteraction(event, this.env);
        if (interaction) {
          this.ctx.waitUntil(
            this.ifActive(interaction.message, () =>
              this.handleInteraction(interaction),
            ),
          );
          return;
        }
        const message = parseGatewayMessage(event, this.env);
        if (message) {
          this.ctx.waitUntil(
            this.ifActive(message, () => this.deliver(message)),
          );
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
      this.ctx.waitUntil(this.registerAllCommands());
    } catch {
      console.error('discord-gateway: connection attempt failed');
      this.connection = null;
    } finally {
      this.starting = false;
    }
  }

  /**
   * Runs on every connection, so a deploy updates the commands by itself. A
   * resumed session gets no GUILD_CREATE events, so list the servers instead.
   */
  private async registerAllCommands(): Promise<void> {
    try {
      const guilds = await getCurrentUserGuilds({});
      await Promise.all(
        guilds.map(async ({ id }) => id && this.registerCommands(id)),
      );
    } catch (error) {
      console.error('discord-gateway: listing servers failed', {
        reason: describeDiscordRestError(error),
      });
    }
  }

  private async registerCommands(guild: string): Promise<void> {
    if (this.registered.has(guild)) {
      return;
    }
    this.registered.add(guild);
    try {
      await bulkOverwriteGuildApplicationCommands({
        application: this.env.DISCORD_APPLICATION_ID,
        guild,
        body: COMMANDS,
      });
    } catch (error) {
      this.registered.delete(guild);
      console.error('discord-gateway: command registration failed', {
        guild,
        reason: describeDiscordRestError(error),
      });
    }
  }

  /** The server's mode, or undefined if the owner never turned the bot on there. */
  private serverMode(guildId: string): Mode | undefined {
    return (
      loadMode(this.ctx.storage.kv, { guildId }) ??
      (guildIds(this.env).includes(guildId) ? 'ambient' : undefined)
    );
  }

  /** A thread's own mode, then its parent channel's, then the server's. */
  public async channelMode(guildId: string, channelId: string): Promise<Mode> {
    const { kv } = this.ctx.storage;
    const server = this.serverMode(guildId);
    if (!server) {
      return 'off';
    }
    const own = loadMode(kv, { guildId, channelId });
    // Without any channel modes there is nothing to inherit, so skip the lookup.
    if (own || !hasChannelModes(kv, guildId)) {
      return own ?? server;
    }
    const parent = await this.parentOf(channelId);
    return (parent && loadMode(kv, { guildId, channelId: parent })) || server;
  }

  /**
   * A thread's channel. For a channel it is the category, which has no mode.
   * Saved for good: threads never move, and a changed category doesn't matter.
   */
  private async parentOf(channelId: string): Promise<string | undefined> {
    const { kv } = this.ctx.storage;
    const key = `parent:${channelId}`;
    let parent = kv.get<string>(key);
    if (parent === undefined) {
      configureDiscord(this.env.DISCORD_BOT_TOKEN);
      const channel = await getChannel({ channel: channelId });
      parent = ('parentId' in channel && channel.parentId) || '';
      kv.put(key, parent);
    }
    return parent || undefined;
  }

  private async ifActive(
    message: ChannelMessage,
    handle: () => Promise<void>,
  ): Promise<void> {
    try {
      const mode = await this.channelMode(message.guildId, message.channelId);
      if (mode === 'ambient' || (mode === 'mentions' && message.explicit)) {
        await handle();
      }
    } catch (error) {
      // Drop the event, as the bot may be off here.
      console.error('discord-gateway: channel mode lookup failed', {
        reason: describeDiscordRestError(error),
      });
    }
  }

  private async runModelCommand({
    message,
    choice,
  }: NonNullable<ReturnType<typeof parseModelCommand>>): Promise<string> {
    if (!this.serverMode(message.guildId)) {
      return NOT_ENABLED;
    }
    const conversation = await conversationFor(this.env, message);
    return choice === undefined
      ? `This conversation uses \`${await conversation.currentModel()}\`. Available models:\n${modelList}`
      : `This conversation will use \`${await conversation.selectModel(
          choice === 'default' ? undefined : choice,
        )}\` from the next reply.`;
  }

  private async runModeCommand({
    message: { guildId, channelId, author },
    scope,
    choice,
  }: NonNullable<ReturnType<typeof parseModeCommand>>): Promise<string> {
    const { kv } = this.ctx.storage;
    // Whoever adds the bot to a server must not be able to spend its budget.
    if (
      !this.serverMode(guildId) &&
      (scope !== 'server' || author.id !== this.env.DISCORD_OWNER_ID)
    ) {
      return NOT_ENABLED;
    }
    if (scope === 'server') {
      if (choice && choice !== 'default') {
        saveMode(kv, { guildId }, choice);
      }
      const mode = this.serverMode(guildId) ?? 'off';
      return `Server mode: \`${mode}\`. ${modeEffects[mode]}, except in channels with their own mode.`;
    }
    if (choice) {
      saveMode(
        kv,
        { guildId, channelId },
        choice === 'default' ? undefined : choice,
      );
    }
    const mode = await this.channelMode(guildId, channelId).catch(() => null);
    if (!mode) {
      return `${choice ? 'Saved. ' : ''}No mode is set here, and I could not check the parent channel.`;
    }
    const source = loadMode(kv, { guildId, channelId })
      ? 'set here'
      : 'from the parent channel or server';
    return `Mode: \`${mode}\` (${source}). ${modeEffects[mode]}.`;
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
