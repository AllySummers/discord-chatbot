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

const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);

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
        url: z.string(),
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
    url: string;
    size: number;
    content_type?: string;
  }>;
  timestamp: string;
  mentions: string[];
  reply: { id: string; authorId: string | null; text: string } | null;
  explicit: boolean;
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
    attachments: data.attachments,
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
