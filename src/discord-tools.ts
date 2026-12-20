import type Anthropic from '@anthropic-ai/sdk';
import {
  ChannelType,
  createMessage,
  createReaction,
  deleteMessage,
  deleteOwnReaction,
  editMessage,
  getChannel,
  getChannelMessage,
  getChannelMessages,
  getChannelPins,
  getGuildRoles,
  type Message,
} from '@discordkit/client';
import { OverwriteType, PermissionFlagsBits } from 'discord-api-types/v10';
import * as z from 'zod';
import { discordkit } from './discordkit-rest.ts';

const snowflake = /^\d{17,20}$/;
const discordLink =
  /^https:\/\/discord\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?$/;
const channelMention = /^<#(\d{17,20})>$/;
const channel = z
  .string()
  .refine(
    (id) =>
      snowflake.test(id) || channelMention.test(id) || discordLink.test(id),
    {
      error: 'Provide a valid channel ID, mention, or Discord link.',
    },
  )
  .describe(
    'Public text channel ID, mention, or Discord link. Omit for the current channel.',
  )
  .optional();
const limit = z.int().min(1).max(20).default(10);
const customEmoji = /^\w{2,32}:\d{17,20}$/;
const customEmojiMention = /^<a?:(\w{2,32}:\d{17,20})>$/;
const segmenter = new Intl.Segmenter();
const emoji = z
  .string()
  .max(60)
  .transform((value) => value.replace(customEmojiMention, '$1'))
  .refine(
    (value) =>
      customEmoji.test(value) ||
      (/\p{Extended_Pictographic}|\p{Emoji_Presentation}|\u20E3/u.test(value) &&
        [...segmenter.segment(value)].length === 1),
    {
      error:
        'Provide one Unicode emoji or a Discord custom emoji with its name and ID.',
    },
  )
  .describe(
    'One emoji: Unicode (👍), Discord custom emoji markup (<:name:id> or <a:name:id>), or name:id.',
  );

const tool = <Schema extends z.ZodObject>(
  name: string,
  description: string,
  schema: Schema,
) => ({ name, description, schema });

const messageIdSchema = z.string().regex(snowflake);
const content = z.string().trim().min(1).max(1800);
const mentionsDisabled = { parse: [], repliedUser: false };
const writeNames = new Set([
  'discord_send_message',
  'discord_add_reaction',
  'discord_remove_reaction',
  'discord_edit_message',
  'discord_delete_message',
]);
export const isDiscordWrite = (name: string) => writeNames.has(name);

const tools = [
  tool(
    'discord_send_message',
    'Send a message to the current channel. Supply reply_to to reply inline to a specific message in that channel.',
    z.strictObject({ content, reply_to: messageIdSchema.optional() }),
  ),
  tool(
    'discord_edit_message',
    'Correct a message previously sent by this bot in the current channel.',
    z.strictObject({ owned_message: messageIdSchema, content }),
  ),
  tool(
    'discord_delete_message',
    'Delete a message previously sent by this bot in the current channel.',
    z.strictObject({ owned_message: messageIdSchema }),
  ),
  tool(
    'discord_get_message',
    'Read one message from a text channel the bot can access. Prefer a message link if supplied.',
    z.strictObject({
      channel,
      message: z
        .string()
        .refine(
          (id) => snowflake.test(id) || Boolean(discordLink.exec(id)?.at(3)),
          {
            error: 'Provide a valid message ID or Discord message link.',
          },
        )
        .describe('Message ID or Discord message link.'),
    }),
  ),
  tool(
    'discord_recent_messages',
    'Read recent messages from a text channel the bot can access, newest first. Use only when needed for the request.',
    z.strictObject({ channel, limit }),
  ),
  tool(
    'discord_get_channel',
    'Read the name, topic, and link of a text channel the bot can access.',
    z.strictObject({ channel }),
  ),
  tool(
    'discord_list_pins',
    'Read pinned messages in a text channel the bot can access, newest pin first.',
    z.strictObject({ channel, limit }),
  ),
  tool(
    'discord_add_reaction',
    'Add the bot’s reaction to the triggering message or a specified message in the current channel.',
    z.strictObject({ emoji, target_message: messageIdSchema.optional() }),
  ),
  tool(
    'discord_remove_reaction',
    'Remove the bot’s own reaction from a message in the current channel.',
    z.strictObject({ emoji, target_message: messageIdSchema.optional() }),
  ),
];

export const discordTools = tools.map(
  ({
    name,
    description,
    schema,
  }): Anthropic.Beta.Agents.BetaManagedAgentsCustomToolParams => {
    const inputSchema = z.toJSONSchema(schema, {
      io: 'input',
      target: 'draft-07',
    });
    delete inputSchema.$schema;
    return {
      type: 'custom',
      name,
      description,
      input_schema: inputSchema,
      permission_policy: { type: 'always_allow' },
    };
  },
);

const publicReadPermissions = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
];

const hasPermission = (permissions: string, bit: bigint) =>
  (BigInt(permissions) / bit) % 2n === 1n;

export class DiscordToolError extends Error {
  public override name = 'DiscordToolError';
}

export const runDiscordTool = async (
  token: string,
  context: {
    guildId: string;
    currentChannel: string;
    triggeringMessage: string;
    botId?: string;
    callId?: string;
  },
  name: string,
  input: unknown,
): Promise<unknown> => {
  const { guildId, currentChannel, triggeringMessage } = context;
  if (
    !snowflake.test(guildId) ||
    !snowflake.test(currentChannel) ||
    !snowflake.test(triggeringMessage)
  ) {
    throw new DiscordToolError('Missing Discord conversation context.');
  }
  const definition = tools.find((entry) => entry.name === name);
  if (!definition) {
    throw new DiscordToolError('Unknown Discord tool.');
  }
  const parsed = definition.schema.safeParse(input);
  if (!parsed.success) {
    throw new DiscordToolError(z.prettifyError(parsed.error));
  }
  const args = parsed.data;
  discordkit(token);
  if ('emoji' in args) {
    const target = args.target_message ?? triggeringMessage;
    const request = {
      channel: currentChannel,
      message: target,
      emoji: encodeURIComponent(args.emoji),
    };
    await (name === 'discord_remove_reaction'
      ? deleteOwnReaction(request)
      : createReaction(request));
    return { emoji: args.emoji, message_id: target };
  }
  if ('owned_message' in args) {
    const request = { channel: currentChannel, message: args.owned_message };
    const message = await getChannelMessage(request);
    if (
      !context.botId ||
      message.author.id !== context.botId ||
      message.channelId !== currentChannel
    ) {
      throw new DiscordToolError(
        'Only this bot’s own messages in the current channel can be changed.',
      );
    }
    await ('content' in args && typeof args.content === 'string'
      ? editMessage({
          ...request,
          body: { content: args.content, allowedMentions: mentionsDisabled },
        })
      : deleteMessage(request));
    return { message_id: args.owned_message };
  }
  if ('content' in args) {
    const nonce = context.callId
      ? Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              'SHA-256',
              new TextEncoder().encode(context.callId),
            ),
          ),
        )
          .slice(0, 12)
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('')
      : undefined;
    const body = {
      content: args.content,
      allowedMentions: mentionsDisabled,
      ...(nonce && { nonce, enforceNonce: true }),
      ...(args.reply_to && {
        messageReference: { messageId: args.reply_to, failIfNotExists: true },
      }),
    };
    const sent = await createMessage({ channel: currentChannel, body });
    return { message_id: sent.id };
  }
  const linkedChannel = (value: string) => {
    const link = discordLink.exec(value);
    if (link && link[1] !== guildId) {
      throw new DiscordToolError('Discord links must belong to this server.');
    }
    return link;
  };
  let channelId = currentChannel;
  if (args.channel !== undefined) {
    channelId =
      linkedChannel(args.channel)?.at(2) ??
      channelMention.exec(args.channel)?.at(1) ??
      args.channel;
  }
  let messageId: string | undefined;
  if ('message' in args && typeof args.message === 'string') {
    const link = linkedChannel(args.message);
    const channelFromLink = link?.at(2);
    const messageFromLink = link?.at(3);
    if (channelFromLink) {
      if (args.channel !== undefined && channelId !== channelFromLink) {
        throw new DiscordToolError(
          'The message link does not match the requested channel.',
        );
      }
      channelId = channelFromLink;
    }
    messageId = messageFromLink ?? args.message;
  }
  const metadata = await getChannel({ channel: channelId });
  if (
    metadata.id !== channelId ||
    metadata.type !== ChannelType.GUILD_TEXT ||
    metadata.guildId !== guildId ||
    metadata.nsfw === true
  ) {
    throw new DiscordToolError(
      'Only public text channels in this server are supported.',
    );
  }
  const overwrites = metadata.permissionOverwrites;
  if (!Array.isArray(overwrites)) {
    throw new DiscordToolError('Discord did not return channel permissions.');
  }
  const roles = await getGuildRoles({ guild: guildId });
  const everyone = roles.find((role) => role.id === guildId);
  const overwrite = overwrites.find(
    (entry) => entry.id === guildId && entry.type === OverwriteType.Role,
  );
  const isPublic =
    everyone &&
    publicReadPermissions.every((bit) => {
      const granted =
        (hasPermission(everyone.permissions, bit) &&
          !hasPermission(overwrite?.deny ?? '0', bit)) ||
        hasPermission(overwrite?.allow ?? '0', bit);
      const deniedForSomeMembers = overwrites.some(
        (entry) => entry !== overwrite && hasPermission(entry.deny, bit),
      );
      return granted && !deniedForSomeMembers;
    });
  if (!isPublic) {
    throw new DiscordToolError(
      'This channel is not readable by everyone in the server.',
    );
  }
  const url = `https://discord.com/channels/${guildId}/${channelId}`;
  const summarize = (message: Message) => ({
    id: message.id,
    author: message.author.globalName ?? message.author.username,
    text: message.content.slice(0, 1800),
    timestamp: message.timestamp,
    url: `${url}/${message.id}`,
  });
  if (messageId) {
    return summarize(
      await getChannelMessage({ channel: channelId, message: messageId }),
    );
  }
  if (name === 'discord_get_channel') {
    return {
      id: channelId,
      name: metadata.name,
      topic: metadata.topic ?? null,
      url,
    };
  }
  if (!('limit' in args) || typeof args.limit !== 'number') {
    throw new DiscordToolError('Missing message list options.');
  }
  if (name === 'discord_list_pins') {
    // The endpoint returns an object, despite the current package return type.
    const pins = (await getChannelPins({
      channel: channelId,
      params: { limit: args.limit },
    })) as unknown as { items: Array<{ message: Message }>; hasMore: boolean };
    return {
      messages: pins.items.map(({ message }) => summarize(message)),
      has_more: pins.hasMore,
    };
  }
  const messages = await getChannelMessages({
    channel: channelId,
    params: {
      limit: args.limit,
      ...(channelId === currentChannel ? { before: triggeringMessage } : {}),
    },
  });
  return messages.map((message) => summarize(message));
};
