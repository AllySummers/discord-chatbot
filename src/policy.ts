import * as z from 'zod';
import type { Env } from './env';

/** Validate a raw Discord Gateway message before routing it. */
export const isAllowedMessage = (data: unknown, guildId: string): boolean => {
  if (!data || typeof data !== 'object' || !guildId) {
    return false;
  }
  const message = data as Record<string, unknown>;
  const { author } = message;
  if (!author || typeof author !== 'object') {
    return false;
  }
  const user = author as Record<string, unknown>;
  return (
    message.guild_id === guildId &&
    typeof message.channel_id === 'string' &&
    typeof message.id === 'string' &&
    typeof user.id === 'string' &&
    user.bot !== true &&
    (message.webhook_id === undefined || message.webhook_id === null)
  );
};

export const channelIds = (value = '') =>
  value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

export const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);

export const allowedChannel = (env: Env, guildId: string, channelId: string) =>
  snowflake(guildId) &&
  guildId === env.DISCORD_GUILD_ID &&
  snowflake(channelId) &&
  channelIds(env.DISCORD_CHANNEL_IDS).includes(channelId);

export const readableChannels = (env: Env, current: string) => {
  const shared = channelIds(env.DISCORD_SHARED_CHANNEL_IDS);
  return shared.includes(current)
    ? shared.filter((id) => allowedChannel(env, env.DISCORD_GUILD_ID, id))
    : [current];
};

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
  attachments: z
    .array(
      z.object({
        id: z.string(),
        filename: z.string(),
        size: z.number(),
        content_type: z.string().optional(),
      }),
    )
    .optional(),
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
    })
    .nullish(),
});
const gatewayEnvelope = z.object({
  type: z.literal('GATEWAY_MESSAGE_CREATE'),
  data: gatewayMessage,
});

const clipped = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';

export interface ChannelMessage {
  id: string;
  guildId: string;
  channelId: string;
  author: { id: string; name: string };
  text: string;
  attachments?: Array<{
    id: string;
    filename: string;
    unavailable: boolean;
    size: number;
    content_type?: string;
  }>;
  timestamp: string;
  mentions: string[];
  reply: { id: string; authorId: string | null; text: string } | null;
  explicit: boolean;
  interactionMessageId?: string;
  scheduled?: { scheduleId: string; dueAt: string; mode: 'message' | 'agent' };
}

export const parseGatewayMessage = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_ID' | 'DISCORD_APPLICATION_ID'>,
): ChannelMessage | undefined => {
  const parsed = gatewayEnvelope.safeParse(event);
  if (
    !parsed.success ||
    !isAllowedMessage(parsed.data.data, env.DISCORD_GUILD_ID)
  ) {
    return;
  }
  const { data } = parsed.data;
  const bot = env.DISCORD_APPLICATION_ID;
  if (
    !snowflake(bot) ||
    ![data.id, data.guild_id, data.channel_id, data.author.id].every((id) =>
      snowflake(id),
    ) ||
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
    attachments: data.attachments?.slice(0, 10).map((file) => ({
      ...file,
      filename: file.filename.slice(0, 256),
      unavailable: true,
    })),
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

/** A component click is an explicit request tied to a bot-authored message. */
export const parseGatewayInteraction = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_ID' | 'DISCORD_APPLICATION_ID'>,
): { message: ChannelMessage; token: string } | undefined => {
  const schema = z.object({
    type: z.literal('GATEWAY_INTERACTION_CREATE'),
    data: z.object({
      id: z.string(),
      token: z.string().min(1),
      application_id: z.string(),
      type: z.literal(3),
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
  const parsed = schema.safeParse(event);
  if (!parsed.success) {
    return;
  }
  const d = parsed.data.data;
  if (
    d.guild_id !== env.DISCORD_GUILD_ID ||
    d.application_id !== env.DISCORD_APPLICATION_ID ||
    d.message.author.id !== env.DISCORD_APPLICATION_ID ||
    d.member.user.bot ||
    d.member.user.system ||
    d.member.user.id === env.DISCORD_APPLICATION_ID ||
    ![d.id, d.guild_id, d.channel_id, d.message.id, d.member.user.id].every(
      (id) => snowflake(id),
    )
  ) {
    return;
  }
  return {
    token: d.token,
    message: {
      id: d.id,
      guildId: d.guild_id,
      channelId: d.channel_id,
      author: {
        id: d.member.user.id,
        name: clipped(
          d.member.nick ?? d.member.user.global_name ?? d.member.user.username,
          80,
        ),
      },
      text: JSON.stringify({
        component: d.data.custom_id.slice(4),
        values: d.data.values ?? [],
        source_message_id: d.message.id,
        source_message: clipped(d.message.content, 1000),
      }),
      timestamp: new Date().toISOString(),
      mentions: [],
      reply: null,
      explicit: true,
      interactionMessageId: d.message.id,
    },
  };
};

export const parseModalSubmission = (
  event: unknown,
  env: Pick<Env, 'DISCORD_GUILD_ID' | 'DISCORD_APPLICATION_ID'>,
):
  | { message: ChannelMessage; token: string; submission: string }
  | undefined => {
  const schema = z.object({
    type: z.literal('GATEWAY_INTERACTION_CREATE'),
    data: z.object({
      id: z.string(),
      token: z.string().min(1),
      application_id: z.string(),
      type: z.literal(5),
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
      data: z.object({
        custom_id: z.string().regex(/^bot:s:[0-9a-f-]{36}$/),
        components: z.array(z.unknown()).max(10),
        resolved: z
          .object({
            attachments: z
              .record(
                z.string(),
                z.object({
                  filename: z.string(),
                  size: z.number(),
                  content_type: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    }),
  });
  const result = schema.safeParse(event);
  if (!result.success) {
    return;
  }
  const d = result.data.data;
  if (
    d.guild_id !== env.DISCORD_GUILD_ID ||
    d.application_id !== env.DISCORD_APPLICATION_ID ||
    d.member.user.bot ||
    d.member.user.system ||
    d.member.user.id === env.DISCORD_APPLICATION_ID ||
    ![d.id, d.guild_id, d.channel_id, d.member.user.id].every((id) =>
      snowflake(id),
    )
  ) {
    return;
  }
  const input = JSON.stringify({
    modal_submission: d.data.components,
    unavailable_attachments: d.data.resolved?.attachments,
  });
  if (input.length > 16_000) {
    return;
  }
  return {
    token: d.token,
    submission: d.data.custom_id.slice(6),
    message: {
      id: d.id,
      guildId: d.guild_id,
      channelId: d.channel_id,
      author: {
        id: d.member.user.id,
        name: clipped(
          d.member.nick ?? d.member.user.global_name ?? d.member.user.username,
          80,
        ),
      },
      text: input,
      timestamp: new Date().toISOString(),
      mentions: [],
      reply: null,
      explicit: true,
    },
  };
};
