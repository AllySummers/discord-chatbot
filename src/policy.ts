import * as z from 'zod';
import { MODEL_CHOICES } from './commands';
import type { Env } from './env';
import type { SiteCommand } from './sites';

export const snowflakePattern = /^\d{17,20}$/;

export const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && snowflakePattern.test(value);

/** The servers the bot works in, from a comma-separated list. */
export const guildIds = (env: Pick<Env, 'DISCORD_GUILD_IDS'>) =>
  env.DISCORD_GUILD_IDS.split(',').map((id) => id.trim());

/** Discord's own permissions decide which channels in a server the bot gets. */
export const inServer = (
  env: Pick<Env, 'DISCORD_GUILD_IDS'>,
  guildId: string,
  channelId: string,
) =>
  snowflake(guildId) && guildIds(env).includes(guildId) && snowflake(channelId);

const gatewayAttachment = z.object({
  id: z.string(),
  filename: z.string(),
  url: z.string(),
  size: z.number(),
  content_type: z.string().optional(),
});
const gatewayAuthor = z.object({
  id: z.unknown().optional(),
  username: z.unknown().optional(),
  global_name: z.unknown().optional(),
});
const gatewayMessage = z.object({
  id: z.string(),
  guild_id: z.string(),
  channel_id: z.string(),
  type: z.number().optional(),
  author: gatewayAuthor.extend({
    id: z.string(),
    bot: z.unknown().optional(),
    system: z.unknown().optional(),
  }),
  member: z.object({ nick: z.unknown().optional() }).nullish(),
  content: z.unknown().optional(),
  attachments: z.array(gatewayAttachment).optional(),
  timestamp: z.unknown().optional(),
  webhook_id: z.unknown().optional(),
  mentions: z.array(gatewayAuthor.nullish()).optional(),
  message_reference: z
    .object({
      message_id: z.unknown().optional(),
      channel_id: z.string().optional(),
    })
    .nullish(),
  referenced_message: z
    .object({
      author: gatewayAuthor.nullish(),
      content: z.unknown().optional(),
      id: z.string().optional(),
      channel_id: z.string().optional(),
      attachments: z.array(gatewayAttachment).optional(),
    })
    .nullish(),
});
const gatewayEnvelope = z.object({
  type: z.literal('GATEWAY_MESSAGE_CREATE'),
  data: gatewayMessage,
});

const clipped = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  content_type?: string;
  /** Set when the file is on the message being replied to. */
  from_reply?: boolean;
  /** Carries an access token. Never show it to the model or log it. */
  url?: string;
  /** Where the file was saved, if it was: the workspace or `sandbox:/`. */
  path?: string;
  error?: string;
}

export interface ChannelMessage {
  id: string;
  guildId: string;
  channelId: string;
  author: { id: string; name: string };
  text: string;
  attachments?: Attachment[];
  timestamp: string;
  mentions: string[];
  reply: { id: string; authorId: string | null; text: string } | null;
  explicit: boolean;
  interactionMessageId?: string;
  interaction?: {
    component?: string;
    values?: string[];
    source_message_id?: string;
    source_message?: string;
    modal_submission?: unknown[];
  };
  scheduled?: { scheduleId: string; dueAt: string; mode: 'message' | 'agent' };
}

const listAttachments = (
  files: Array<z.output<typeof gatewayAttachment>> = [],
  fromReply = false,
): Attachment[] =>
  files.slice(0, 10).map((file) => ({
    ...file,
    filename: file.filename.slice(0, 256),
    ...(fromReply && { from_reply: true }),
  }));

/**
 * The command must follow a leading bot mention or start a verified reply to
 * the bot.
 */
export const memoryCommand = (message: ChannelMessage, bot: string) => {
  if (!message.explicit || message.scheduled || message.interactionMessageId) {
    return false;
  }
  const text = message.text.trim();
  const mention = new RegExp(`^<@!?${bot}>\\s*`).exec(text)?.[0];
  if (!mention && message.reply?.authorId !== bot) {
    return false;
  }
  return /^(?:remember|forget|correct memory|update memory)\s+\S/i.test(
    text.slice(mention?.length ?? 0),
  );
};

export const parseGatewayMessage = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
): ChannelMessage | undefined => {
  const parsed = gatewayEnvelope.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const { data } = parsed.data;
  const bot = env.DISCORD_APPLICATION_ID;
  if (
    !inServer(env, data.guild_id, data.channel_id) ||
    data.author.bot === true ||
    (data.webhook_id !== undefined && data.webhook_id !== null) ||
    !snowflake(bot) ||
    !snowflake(data.id) ||
    !snowflake(data.author.id) ||
    data.author.id === bot ||
    data.author.system === true ||
    (data.type !== 0 && data.type !== 19)
  ) {
    return;
  }
  const mentions = Array.isArray(data.mentions)
    ? data.mentions.map((user) => user?.id).filter((id) => snowflake(id))
    : [];
  const reference = data.message_reference;
  const quoted = data.referenced_message;
  const replyId = reference?.message_id;
  const localReply =
    data.type === 19 &&
    snowflake(replyId) &&
    (reference?.channel_id === undefined ||
      reference.channel_id === data.channel_id);
  const match =
    localReply &&
    quoted?.id === replyId &&
    quoted.channel_id === data.channel_id;
  const authorId =
    match && snowflake(quoted?.author?.id) ? quoted.author.id : null;
  const explicit = mentions.includes(bot) || authorId === bot;
  const text = clipped(data.content, 2000);
  // A reply often asks about the file it quotes, so include that too.
  const attachments = [
    ...listAttachments(data.attachments),
    ...(match && explicit ? listAttachments(quoted?.attachments, true) : []),
  ];
  if (!explicit && !text.trim() && !data.attachments?.length) {
    return;
  }
  return {
    id: data.id,
    guildId: data.guild_id,
    channelId: data.channel_id,
    author: {
      id: data.author.id,
      name: clipped(
        data.member?.nick ?? data.author.global_name ?? data.author.username,
        80,
      ),
    },
    text,
    ...(attachments.length && { attachments }),
    timestamp: clipped(data.timestamp, 40),
    mentions: mentions.slice(0, 20),
    reply: localReply
      ? {
          id: replyId,
          authorId,
          text: match ? clipped(quoted?.content, 400) : '',
        }
      : null,
    explicit,
  };
};

const interactionSchema = z.object({
  id: z.string(),
  token: z.string().min(1),
  application_id: z.string(),
  guild_id: z.string(),
  channel_id: z.string(),
  member: z.object({
    nick: z.string().nullish(),
    user: z.object({
      id: z.string(),
      username: z.string().optional(),
      global_name: z.string().nullish(),
      bot: z.boolean().optional(),
      system: z.boolean().optional(),
    }),
  }),
});

/**
 * The checks and fields that clicks, modal submissions and commands share. All
 * are explicit requests from a person.
 */
const interactionRequest = (
  d: z.output<typeof interactionSchema>,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
): ChannelMessage | undefined => {
  const { user, nick } = d.member;
  if (
    !inServer(env, d.guild_id, d.channel_id) ||
    d.application_id !== env.DISCORD_APPLICATION_ID ||
    user.bot ||
    user.system ||
    user.id === env.DISCORD_APPLICATION_ID ||
    !snowflake(d.id) ||
    !snowflake(user.id)
  ) {
    return;
  }
  return {
    id: d.id,
    guildId: d.guild_id,
    channelId: d.channel_id,
    author: {
      id: user.id,
      name: clipped(nick ?? user.global_name ?? user.username, 80),
    },
    text: '',
    timestamp: new Date().toISOString(),
    mentions: [],
    reply: null,
    explicit: true,
  };
};

const clickSchema = z.object({
  type: z.literal('GATEWAY_INTERACTION_CREATE'),
  data: interactionSchema.extend({
    type: z.literal(3),
    message: z.object({
      id: z.string(),
      content: z.string().optional(),
      author: z.object({ id: z.string() }),
    }),
    data: z.object({
      custom_id: z.string().startsWith('bot:').max(100),
      component_type: z.union([
        z.literal(2),
        z.literal(3),
        z.literal(5),
        z.literal(6),
        z.literal(7),
        z.literal(8),
      ]),
      values: z.array(z.string().max(100)).max(25).optional(),
    }),
  }),
});

/** A component click is tied to a bot-authored message. */
export const parseGatewayInteraction = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
): { message: ChannelMessage; token: string } | undefined => {
  const parsed = clickSchema.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const d = parsed.data.data;
  const message = interactionRequest(d, env);
  if (
    !message ||
    d.message.author.id !== env.DISCORD_APPLICATION_ID ||
    !snowflake(d.message.id)
  ) {
    return;
  }
  return {
    token: d.token,
    message: {
      ...message,
      interaction: {
        component: d.data.custom_id.slice(4),
        values: d.data.values ?? [],
        source_message_id: d.message.id,
        source_message: clipped(d.message.content, 1000),
      },
      interactionMessageId: d.message.id,
    },
  };
};

const modelCommandSchema = z.object({
  type: z.literal('GATEWAY_INTERACTION_CREATE'),
  data: interactionSchema.extend({
    type: z.literal(2),
    data: z.object({
      name: z.enum(['model', 'models']),
      options: z.array(z.object({ value: z.enum(MODEL_CHOICES) })).optional(),
    }),
  }),
});

/** `/model` has a `choice`. `/models` doesn't, as it only shows them. */
export const parseModelCommand = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
):
  | {
      message: ChannelMessage;
      token: string;
      choice?: (typeof MODEL_CHOICES)[number];
    }
  | undefined => {
  const parsed = modelCommandSchema.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const d = parsed.data.data;
  const message = interactionRequest(d, env);
  return (
    message && { message, token: d.token, choice: d.data.options?.[0]?.value }
  );
};

const siteCommandSchema = z.object({
  type: z.literal('GATEWAY_INTERACTION_CREATE'),
  data: interactionSchema.extend({
    type: z.literal(2),
    data: z.object({
      name: z.literal('site'),
      options: z.tuple([
        z.object({
          name: z.enum(['create', 'delete']),
          options: z.array(z.object({ name: z.string(), value: z.string() })),
        }),
      ]),
    }),
  }),
});

/** Checks the shape only. `runSiteCommand` explains a bad name or prompt. */
export const parseSiteCommand = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
):
  | { message: ChannelMessage; token: string; command: SiteCommand }
  | undefined => {
  const parsed = siteCommandSchema.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const d = parsed.data.data;
  const message = interactionRequest(d, env);
  const [{ name: action, options }] = d.data.options;
  const option = (key: string) =>
    options.find((entry) => entry.name === key)?.value ?? '';
  const name = option('name');
  return (
    message && {
      message,
      token: d.token,
      command:
        action === 'create'
          ? { action, name, prompt: option('prompt') }
          : { action, name },
    }
  );
};

const modalSubmissionSchema = z.object({
  type: z.literal('GATEWAY_INTERACTION_CREATE'),
  data: interactionSchema.extend({
    type: z.literal(5),
    data: z.object({
      custom_id: z.string().regex(/^bot:s:[0-9a-f-]{36}$/),
      components: z.array(z.unknown()).max(10),
      resolved: z
        .object({
          attachments: z
            .record(z.string(), gatewayAttachment.omit({ id: true }))
            .optional(),
        })
        .optional(),
    }),
  }),
});

export const parseModalSubmission = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_IDS' | 'DISCORD_APPLICATION_ID'>,
):
  | { message: ChannelMessage; token: string; submission: string }
  | undefined => {
  const parsed = modalSubmissionSchema.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const d = parsed.data.data;
  const message = interactionRequest(d, env);
  const interaction = { modal_submission: d.data.components };
  // Uploads travel separately so their URLs stay out of the interaction text.
  const attachments = listAttachments(
    Object.entries(d.data.resolved?.attachments ?? {}).map(([id, file]) => ({
      id,
      ...file,
    })),
  );
  if (!message || JSON.stringify(interaction).length > 16_000) {
    return;
  }
  return {
    token: d.token,
    submission: d.data.custom_id.slice(6),
    message: {
      ...message,
      interaction,
      ...(attachments.length && { attachments }),
    },
  };
};
