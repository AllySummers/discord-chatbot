import type { Env } from './env';

/** Validate a raw Discord Gateway message before routing it. */
export const isAllowedMessage = (
  data: unknown,
  guildId: string,
  channelIds: ReadonlyArray<string>,
): boolean => {
  if (
    !data ||
    typeof data !== 'object' ||
    !guildId ||
    channelIds.length === 0
  ) {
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
    channelIds.includes(message.channel_id) &&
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

interface GatewayAuthor {
  id?: unknown;
  username?: unknown;
  global_name?: unknown;
}

const clipped = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';

export interface ChannelMessage {
  id: string;
  guildId: string;
  channelId: string;
  author: { id: string; name: string };
  text: string;
  timestamp: string;
  mentions: string[];
  reply: { id: string; authorId: string | null; text: string } | null;
  explicit: boolean;
}

export const parseGatewayMessage = (
  event: unknown,
  env: Pick<
    Env,
    'DISCORD_GUILD_ID' | 'DISCORD_CHANNEL_IDS' | 'DISCORD_APPLICATION_ID'
  >,
): ChannelMessage | undefined => {
  const envelope = event as { type?: unknown; data?: unknown } | null;
  if (
    envelope?.type !== 'GATEWAY_MESSAGE_CREATE' ||
    !isAllowedMessage(
      envelope.data,
      env.DISCORD_GUILD_ID,
      channelIds(env.DISCORD_CHANNEL_IDS),
    )
  ) {
    return;
  }
  const data = envelope.data as {
    id: string;
    guild_id: string;
    channel_id: string;
    type?: number;
    author: GatewayAuthor & { id: string; system?: boolean };
    member?: { nick?: string };
    content?: unknown;
    timestamp?: unknown;
    mentions?: GatewayAuthor[];
    message_reference?: {
      message_id?: unknown;
      type?: number;
      channel_id?: string;
    };
    referenced_message?: {
      author?: GatewayAuthor;
      content?: unknown;
      id?: string;
      channel_id?: string;
    };
  };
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
  if (!explicit && !text.trim()) {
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
