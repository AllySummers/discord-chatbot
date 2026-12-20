import type Anthropic from '@anthropic-ai/sdk';
import {
  createMessage,
  createReaction,
  deleteMessage,
  deleteOwnReaction,
  editMessage,
  getChannelMessage,
  getChannelMessages,
  getChannelPins,
  type Message,
} from '@discordkit/client';
import * as z from 'zod';
// oxlint-disable-next-line import/extensions -- native Node runs provisioning directly
import { DiscordToolError, type Discord } from './discordkit-rest.ts';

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

interface ToolContext {
  discord: Discord;
  guildId: string;
  currentChannel: string;
  triggeringMessage: string;
  botId?: string;
  callId?: string;
}

const messageIdSchema = z.string().regex(snowflake);
const content = z.string().trim().min(1).max(1800);
const mentionsDisabled = { parse: [], repliedUser: false };

// Keep each tool's input and handler together so dispatch never depends on the
// shape of another tool's arguments.
const tool = <Schema extends z.ZodObject>(definition: {
  description: string;
  schema: Schema;
  write?: boolean;
  execute: (context: ToolContext, args: z.output<Schema>) => Promise<unknown>;
}) => ({
  ...definition,
  run: (context: ToolContext, input: unknown) => {
    const parsed = definition.schema.safeParse(input);
    if (!parsed.success) {
      throw new DiscordToolError(z.prettifyError(parsed.error));
    }
    return definition.execute(context, parsed.data);
  },
});

const resolveChannel = async (
  context: ToolContext,
  channelInput?: string,
  message?: string,
) => {
  const linkedChannel = (value: string) => {
    const link = discordLink.exec(value);
    if (link && link[1] !== context.guildId) {
      throw new DiscordToolError('Discord links must belong to this server.');
    }
    return link;
  };
  let channelId =
    channelInput === undefined
      ? context.currentChannel
      : (linkedChannel(channelInput)?.at(2) ??
        channelMention.exec(channelInput)?.at(1) ??
        channelInput);
  let messageId = message;
  if (message !== undefined) {
    const link = linkedChannel(message);
    const channelFromLink = link?.at(2);
    if (channelFromLink) {
      if (channelInput !== undefined && channelId !== channelFromLink) {
        throw new DiscordToolError(
          'The message link does not match the requested channel.',
        );
      }
      channelId = channelFromLink;
    }
    messageId = link?.at(3) ?? message;
  }
  const metadata = await context.discord.publicChannel(
    context.guildId,
    channelId,
  );
  const url = `https://discord.com/channels/${context.guildId}/${channelId}`;
  const summarize = (entry: Message) => ({
    id: entry.id,
    author: entry.author.globalName ?? entry.author.username,
    text: entry.content.slice(0, 1800),
    timestamp: entry.timestamp,
    url: `${url}/${entry.id}`,
  });
  return { channelId, messageId, metadata, url, summarize };
};

const checkOwnedMessage = async (context: ToolContext, message: string) => {
  const request = { channel: context.currentChannel, message };
  const existing = await getChannelMessage(request);
  if (
    !context.botId ||
    existing.author.id !== context.botId ||
    existing.channelId !== context.currentChannel
  ) {
    throw new DiscordToolError(
      'Only this bot’s own messages in the current channel can be changed.',
    );
  }
  return request;
};

const tools = {
  discord_send_message: tool({
    description:
      'Send a message to the current channel. Supply reply_to to reply inline to a specific message in that channel.',
    schema: z.strictObject({ content, reply_to: messageIdSchema.optional() }),
    write: true,
    execute: async (context, args) => {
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
      const sent = await createMessage({
        channel: context.currentChannel,
        body: {
          content: args.content,
          allowedMentions: mentionsDisabled,
          ...(nonce && { nonce, enforceNonce: true }),
          ...(args.reply_to && {
            messageReference: {
              messageId: args.reply_to,
              failIfNotExists: true,
            },
          }),
        },
      });
      return { message_id: sent.id };
    },
  }),
  discord_edit_message: tool({
    description:
      'Correct a message previously sent by this bot in the current channel.',
    schema: z.strictObject({ owned_message: messageIdSchema, content }),
    write: true,
    execute: async (context, args) => {
      const request = await checkOwnedMessage(context, args.owned_message);
      await editMessage({
        ...request,
        body: { content: args.content, allowedMentions: mentionsDisabled },
      });
      return { message_id: args.owned_message };
    },
  }),
  discord_delete_message: tool({
    description:
      'Delete a message previously sent by this bot in the current channel.',
    schema: z.strictObject({ owned_message: messageIdSchema }),
    write: true,
    execute: async (context, args) => {
      await deleteMessage(await checkOwnedMessage(context, args.owned_message));
      return { message_id: args.owned_message };
    },
  }),
  discord_get_message: tool({
    description:
      'Read one message from a text channel the bot can access. Prefer a message link if supplied.',
    schema: z.strictObject({
      channel,
      message: z
        .string()
        .refine(
          (id) => snowflake.test(id) || Boolean(discordLink.exec(id)?.at(3)),
          { error: 'Provide a valid message ID or Discord message link.' },
        )
        .describe('Message ID or Discord message link.'),
    }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(
        context,
        args.channel,
        args.message,
      );
      return resolved.summarize(
        await getChannelMessage({
          channel: resolved.channelId,
          message: resolved.messageId ?? args.message,
        }),
      );
    },
  }),
  discord_recent_messages: tool({
    description:
      'Read recent messages from a text channel the bot can access, newest first. Use only when needed for the request.',
    schema: z.strictObject({ channel, limit }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      const messages = await getChannelMessages({
        channel: resolved.channelId,
        params: {
          limit: args.limit,
          ...(resolved.channelId === context.currentChannel
            ? { before: context.triggeringMessage }
            : {}),
        },
      });
      return messages.map((message) => resolved.summarize(message));
    },
  }),
  discord_get_channel: tool({
    description:
      'Read the name, topic, and link of a text channel the bot can access.',
    schema: z.strictObject({ channel }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      return {
        id: resolved.channelId,
        name: resolved.metadata.name,
        topic: resolved.metadata.topic ?? null,
        url: resolved.url,
      };
    },
  }),
  discord_list_pins: tool({
    description:
      'Read pinned messages in a text channel the bot can access, newest pin first.',
    schema: z.strictObject({ channel, limit }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      // The endpoint returns an object, despite the current package return type.
      const pins = (await getChannelPins({
        channel: resolved.channelId,
        params: { limit: args.limit },
      })) as unknown as {
        items: Array<{ message: Message }>;
        hasMore: boolean;
      };
      return {
        messages: pins.items.map(({ message }) => resolved.summarize(message)),
        has_more: pins.hasMore,
      };
    },
  }),
  discord_add_reaction: tool({
    description:
      'Add the bot’s reaction to the triggering message or a specified message in the current channel.',
    schema: z.strictObject({
      emoji,
      target_message: messageIdSchema.optional(),
    }),
    write: true,
    execute: async (context, args) => {
      const target = args.target_message ?? context.triggeringMessage;
      await createReaction({
        channel: context.currentChannel,
        message: target,
        emoji: encodeURIComponent(args.emoji),
      });
      return { emoji: args.emoji, message_id: target };
    },
  }),
  discord_remove_reaction: tool({
    description:
      'Remove the bot’s own reaction from a message in the current channel.',
    schema: z.strictObject({
      emoji,
      target_message: messageIdSchema.optional(),
    }),
    write: true,
    execute: async (context, args) => {
      const target = args.target_message ?? context.triggeringMessage;
      await deleteOwnReaction({
        channel: context.currentChannel,
        message: target,
        emoji: encodeURIComponent(args.emoji),
      });
      return { emoji: args.emoji, message_id: target };
    },
  }),
};

const findTool = (name: string) =>
  Object.hasOwn(tools, name) ? tools[name as keyof typeof tools] : undefined;

export const isDiscordWrite = (name: string) => findTool(name)?.write === true;

export const discordTools = Object.entries(tools).map(
  ([
    name,
    { description, schema },
  ]): Anthropic.Beta.Agents.BetaManagedAgentsCustomToolParams => {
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

export const runDiscordTool = async (
  context: ToolContext,
  name: string,
  input: unknown,
): Promise<unknown> => {
  if (
    !snowflake.test(context.guildId) ||
    !snowflake.test(context.currentChannel) ||
    !snowflake.test(context.triggeringMessage)
  ) {
    throw new DiscordToolError('Missing Discord conversation context.');
  }
  const definition = findTool(name);
  if (!definition) {
    throw new DiscordToolError('Unknown Discord tool.');
  }
  return definition.run(context, input);
};
