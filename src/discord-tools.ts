import { setTimeout } from 'node:timers/promises';
import type Anthropic from '@anthropic-ai/sdk';
import {
  createMessage,
  createReaction,
  deleteMessage,
  deleteOwnReaction,
  editMessage,
  getChannel,
  getChannelMessage,
  getChannelMessages,
  getChannelPins,
  getGuildChannels,
  listActiveGuildThreads,
  listPublicArchivedThreads,
  searchGuildMessages,
  type Message,
} from '@discordkit/client';
import * as z from 'zod';
// oxlint-disable-next-line import/extensions -- provisioning runs TypeScript directly
import {
  buildComponents,
  componentsSchema,
  modalsSchema,
  type StoredModal,
} from './components.ts';
// oxlint-disable-next-line import/extensions -- native Node runs provisioning directly
import { DiscordToolError } from './discordkit-rest.ts';
import type { ScheduledTask } from './scheduling';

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
    'Channel ID, mention, or Discord link. Omit for the current channel.',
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
  guildId: string;
  currentChannel: string;
  triggeringMessage: string;
  botId?: string;
  callId?: string;
  saveModal?: (id: string, modal: StoredModal) => Promise<void>;
  schedules?: {
    create: (task: ScheduledTask, at: string) => Promise<unknown>;
    list: () => Promise<unknown>;
    cancel: (id: string, userId: string) => Promise<boolean>;
  };
  userId?: string;
  scheduled?: boolean;
  outputSession?: { client: Anthropic; id: string };
}

const messageIdSchema = z.string().regex(snowflake);
const content = z.string().trim().min(1).max(1800);
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

const attachmentsSchema = z
  .array(
    z.strictObject({
      filename: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/)
        .describe('Unique basename with extension; no directory or path.'),
      content_type: z
        .string()
        .max(255)
        .regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:;[ -~]+)?$/)
        .optional()
        .describe(
          'MIME type, e.g. application/json or text/csv. Defaults to plain text for inline files or the CMA file MIME type.',
        ),
      text: z
        .string()
        .max(MAX_ATTACHMENT_BYTES)
        .optional()
        .describe(
          'Exact UTF-8 file content for a text file. Omit to attach a file already written to /mnt/session/outputs/ in the current CMA session.',
        ),
    }),
  )
  .min(1)
  .max(10)
  .refine(
    (files) =>
      new Set(files.map(({ filename }) => filename)).size === files.length,
    { error: 'Attachment filenames must be unique.' },
  )
  .optional()
  .describe('Up to 10 files, 8 MiB total. Use unique filenames.');

const reactionSchema = z.strictObject({
  emoji,
  target_message: messageIdSchema.optional(),
});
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

// Output filenames are resolved only in the server-owned channel session.
const findSessionOutputs = async (
  { client, id }: NonNullable<ToolContext['outputSession']>,
  filenames: string[],
) => {
  // CMA output files may take a few seconds to appear; retry once.
  /* oxlint-disable eslint/no-await-in-loop -- Retry the current session. */
  for (const delay of [0, 3000]) {
    if (delay) {
      await setTimeout(delay);
    }
    const page = await client.beta.files.list({
      scope_id: id,
      betas: ['managed-agents-2026-04-01'],
      limit: 1000,
    });
    if (page.next_page) {
      throw new DiscordToolError('Too many session files to resolve safely.');
    }
    const matches = filenames.map((filename) => {
      const files = page.data.filter(
        (file) =>
          file.filename === filename &&
          file.downloadable === true &&
          file.scope?.type === 'session' &&
          file.scope.id === id,
      );
      if (files.length > 1) {
        throw new DiscordToolError(
          `Multiple outputs named ${filename}. Copy the intended file to a unique filename in /mnt/session/outputs/.`,
        );
      }
      return files[0];
    });
    if (matches.every((file) => file !== undefined)) {
      return matches;
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new DiscordToolError(
    'One or more output files are not available yet. Write them to /mnt/session/outputs/ with unique filenames and try again.',
  );
};

const buildAttachmentFiles = async (
  attachments: z.output<typeof attachmentsSchema>,
  session?: ToolContext['outputSession'],
) => {
  if (!attachments) {
    return;
  }
  let remaining = MAX_ATTACHMENT_BYTES;
  const checkSize = (size: number) => {
    if (!Number.isSafeInteger(size) || size <= 0 || size > remaining) {
      throw new DiscordToolError(
        'Attachments must be non-empty and at most 8 MiB in total.',
      );
    }
    remaining -= size;
  };

  const files = attachments.map(({ filename, text, content_type }) => {
    const blob =
      text === undefined
        ? undefined
        : new Blob([text], {
            type: content_type ?? 'text/plain;charset=utf-8',
          });
    if (blob) {
      checkSize(blob.size);
    }
    return { filename, blob, contentType: content_type };
  });
  const pending = files.filter(({ blob }) => blob === undefined);
  if (pending.length) {
    if (!session) {
      throw new DiscordToolError('CMA output attachments are unavailable.');
    }
    try {
      const outputs = await findSessionOutputs(
        session,
        pending.map(({ filename }) => filename),
      );
      // Validate the entire upload budget before downloading.
      for (const { size_bytes } of outputs) {
        checkSize(size_bytes);
      }
      for (const [index, file] of outputs.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bound Worker memory.
        const response = await session.client.files.download(file.id);
        // oxlint-disable-next-line eslint/no-await-in-loop
        const blob = await response.blob();
        if (blob.size !== file.size_bytes) {
          throw new DiscordToolError('Downloaded output file size mismatch.');
        }
        const attachment = pending[index];
        attachment.blob = blob;
        attachment.contentType ??= file.mime_type;
      }
    } catch (error) {
      if (error instanceof DiscordToolError) {
        throw error;
      }
      throw new DiscordToolError(
        'Could not retrieve the requested CMA output files.',
      );
    }
  }
  return files.map(({ filename, blob, contentType }) => {
    if (!blob) {
      throw new DiscordToolError('Attachment could not be prepared.');
    }
    return {
      filename,
      content: blob,
      contentType: contentType || blob.type || 'application/octet-stream',
    };
  });
};

const resolveChannel = async (
  context: ToolContext,
  channelInput?: string,
  message?: string,
) => {
  let channelId =
    channelInput === undefined
      ? context.currentChannel
      : (discordLink.exec(channelInput)?.at(2) ??
        channelMention.exec(channelInput)?.at(1) ??
        channelInput);
  let messageId = message;
  if (message !== undefined) {
    const link = discordLink.exec(message);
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
  const metadata = await getChannel({ channel: channelId });
  const guildId = 'guildId' in metadata ? (metadata.guildId ?? '@me') : '@me';
  return { channelId, messageId, metadata, guildId };
};

const summarizeMessage = (
  entry: Message,
  guildId: string,
  channelId: string,
) => ({
  id: entry.id,
  author: entry.author.globalName ?? entry.author.username,
  author_id: entry.author.id,
  text: entry.content.slice(0, 1800),
  truncated: entry.content.length > 1800,
  reply_to: entry.messageReference?.messageId ?? null,
  attachments: (entry.attachments ?? [])
    .slice(0, 10)
    .map(({ filename, contentType, size, url }) => ({
      filename,
      content_type: contentType,
      size,
      url,
    })),
  embeds: (entry.embeds ?? [])
    .slice(0, 5)
    .map(({ title, description, url }) => ({
      title,
      description: description?.slice(0, 1000),
      url,
    })),
  reactions: (entry.reactions ?? [])
    .slice(0, 10)
    .map((reaction) => ({ emoji: reaction.emoji, count: reaction.count })),
  timestamp: entry.timestamp,
  url: `https://discord.com/channels/${guildId}/${channelId}/${entry.id}`,
});

const nonceForCall = async (callId: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(callId)),
    ),
  )
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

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
  discord_schedule_create: tool({
    description:
      'Schedule a one-time action in this channel. Use an ISO 8601 date and time with explicit UTC offset. Message mode posts the exact text; agent mode asks the agent to perform a task at that time. Default to Australia/Sydney when no time zone is specified, using the offset on the scheduled date. Always state the scheduled time and time zone.',
    schema: z.strictObject({
      at: z.iso
        .datetime({ offset: true })
        .describe('ISO 8601 timestamp with Z or explicit offset.'),
      mode: z.enum(['message', 'agent']),
      content: z
        .string()
        .trim()
        .min(1)
        .max(1800)
        .describe('Exact message text or the task to perform.'),
    }),
    write: true,
    execute: async (context, args) => {
      if (!context.schedules || !context.userId || !context.callId) {
        throw new DiscordToolError('Scheduling is unavailable.');
      }
      const at = new Date(args.at);
      if (
        at.getTime() <= Date.now() ||
        at.getTime() > Date.now() + 366 * 86_400_000
      ) {
        throw new DiscordToolError('Choose a time within the next 366 days.');
      }
      return context.schedules.create(
        {
          guildId: context.guildId,
          channelId: context.currentChannel,
          creatorId: context.userId,
          sourceMessageId: context.triggeringMessage,
          callId: context.callId,
          mode: args.mode,
          content: args.content,
        },
        args.at,
      );
    },
  }),
  discord_schedule_list: tool({
    description: 'List upcoming scheduled actions for this channel.',
    schema: z.strictObject({}),
    execute: async (context) => {
      if (!context.schedules) {
        throw new DiscordToolError('Scheduling is unavailable.');
      }
      return context.schedules.list();
    },
  }),
  discord_schedule_cancel: tool({
    description:
      'Cancel a scheduled action created by the requesting user in this channel.',
    schema: z.strictObject({ id: z.string().min(1).max(100) }),
    write: true,
    execute: async (context, args) => {
      if (!context.schedules || !context.userId) {
        throw new DiscordToolError('Scheduling is unavailable.');
      }
      return {
        cancelled: await context.schedules.cancel(args.id, context.userId),
      };
    },
  }),
  discord_send_message: tool({
    description:
      'Send a message or attach files to the current channel. Supply reply_to to reply inline. Use attachments with filename, text and optional content_type for UTF-8 exports, or write a file to /mnt/session/outputs/ and supply its filename. Attachments cannot be used with components_v2.',
    schema: z.strictObject({
      content: content.optional(),
      reply_to: messageIdSchema.optional(),
      attachments: attachmentsSchema,
      components: componentsSchema,
      components_v2: z.boolean().optional(),
      modals: modalsSchema,
    }),
    write: true,
    execute: async (context, args) => {
      const nonce = context.callId
        ? await nonceForCall(context.callId)
        : undefined;
      if (args.components_v2 && args.attachments) {
        throw new DiscordToolError(
          'Send attachments in a regular message, not a components V2 message.',
        );
      }
      const files = await buildAttachmentFiles(
        args.attachments,
        context.outputSession,
      );
      const built = await buildComponents(
        args.components,
        args.modals,
        context.saveModal,
      );
      if (!args.content && !built?.length && !files?.length) {
        throw new DiscordToolError(
          'Provide content, components or attachments.',
        );
      }
      if (args.components_v2 && args.content) {
        throw new DiscordToolError(
          'V2 messages use text display components instead of content.',
        );
      }
      const sent = await createMessage({
        channel: context.currentChannel,
        body: {
          ...(args.content && { content: args.content }),
          allowedMentions: context.scheduled
            ? mentionsDisabled
            : { parse: ['users'], repliedUser: false },
          ...(built && { components: built }),
          ...(files && { files }),
          ...(args.components_v2 && { flags: 32_768 }),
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
  meme_search_templates: tool({
    description:
      'Search MemeGen templates by name, keyword, or example text. Use this before making a meme to choose a format that fits the joke. Results include template ID, name, line count, keywords, styles, and example captions.',
    schema: z.strictObject({
      query: z.string().trim().min(1).max(100),
    }),
    execute: async (_context, args) => {
      const response = await fetch(
        `https://api.memegen.link/templates?filter=${encodeURIComponent(args.query)}`,
      );
      if (!response.ok) {
        throw new DiscordToolError(
          `Meme template search failed (${response.status}).`,
        );
      }
      const templates: unknown = await response.json();
      if (!Array.isArray(templates)) {
        throw new DiscordToolError(
          'Meme API returned an invalid template list.',
        );
      }
      return templates.slice(0, 20).map((item) => {
        if (!item || typeof item !== 'object') {
          return {};
        }
        const template = item as Record<string, unknown>;
        const { example } = template;
        return {
          id: template.id,
          name: template.name,
          lines: template.lines,
          keywords: template.keywords,
          styles: template.styles,
          example:
            example && typeof example === 'object'
              ? (example as Record<string, unknown>).text
              : undefined,
        };
      });
    },
  }),
  meme_get_template: tool({
    description:
      'Get MemeGen metadata and example captions for one template ID. Use this to confirm its line count and available styles before generating.',
    schema: z.strictObject({
      template_id: z.string().regex(/^[a-z0-9_-]{1,40}$/i),
    }),
    execute: async (_context, args) => {
      const response = await fetch(
        `https://api.memegen.link/templates/${encodeURIComponent(args.template_id)}`,
      );
      if (!response.ok) {
        throw new DiscordToolError(
          `Meme template lookup failed (${response.status}).`,
        );
      }
      return response.json();
    },
  }),
  meme_generate: tool({
    description:
      'Generate a meme from a MemeGen template and attach the image to the current channel. Search templates first and choose one whose example caption structure fits the joke. Use the template line count and put text lines in order. Optional style must be supported by that template.',
    schema: z.strictObject({
      template_id: z.string().regex(/^[a-z0-9_-]{1,40}$/i),
      text: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
      style: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
      layout: z.enum(['default', 'top']).optional(),
      font: z.string().trim().min(1).max(80).optional(),
      extension: z.enum(['png', 'jpg', 'gif', 'webp']).optional(),
      caption: content
        .optional()
        .describe('Optional message to send with the meme.'),
      reply_to: messageIdSchema.optional(),
    }),
    write: true,
    execute: async (context, args) => {
      const response = await fetch('https://api.memegen.link/images', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          template_id: args.template_id,
          text: args.text,
          ...(args.style && { style: args.style }),
          ...(args.layout && { layout: args.layout }),
          ...(args.font && { font: args.font }),
          ...(args.extension && { extension: args.extension }),
        }),
      });
      if (!response.ok) {
        throw new DiscordToolError(
          `Meme generation failed (${response.status}).`,
        );
      }
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== 'object' ||
        !('url' in result) ||
        typeof result.url !== 'string'
      ) {
        throw new DiscordToolError('Meme API returned an invalid image URL.');
      }
      const imageUrl = new URL(result.url);
      if (
        imageUrl.protocol !== 'https:' ||
        imageUrl.hostname !== 'api.memegen.link'
      ) {
        throw new DiscordToolError(
          'Meme API returned an unexpected image URL.',
        );
      }
      const imageResponse = await fetch(imageUrl);
      const imageType = imageResponse.headers
        .get('content-type')
        ?.split(';')[0];
      if (!imageResponse.ok || !imageType?.startsWith('image/')) {
        throw new DiscordToolError(
          'Could not download the generated meme image.',
        );
      }
      const image = await imageResponse.blob();
      if (image.size === 0 || image.size > 8 * 1024 * 1024) {
        throw new DiscordToolError(
          'Generated meme image is empty or too large to attach.',
        );
      }
      const sent = await createMessage({
        channel: context.currentChannel,
        body: {
          ...(args.caption && { content: args.caption }),
          allowedMentions: context.scheduled
            ? mentionsDisabled
            : { parse: ['users'], repliedUser: false },
          files: [
            { filename: 'meme.png', content: image, contentType: imageType },
          ],
          ...(context.callId && {
            nonce: await nonceForCall(context.callId),
            enforceNonce: true,
          }),
          ...(args.reply_to && {
            messageReference: {
              messageId: args.reply_to,
              failIfNotExists: true,
            },
          }),
        },
      });
      return { message_id: sent.id, image_url: imageUrl.href };
    },
  }),
  discord_edit_message: tool({
    description:
      'Correct a message previously sent by this bot in the current channel.',
    schema: z.strictObject({
      owned_message: messageIdSchema,
      content: content.optional(),
      components: componentsSchema,
      components_v2: z.boolean().optional(),
      modals: modalsSchema,
    }),
    write: true,
    execute: async (context, args) => {
      const request = await checkOwnedMessage(context, args.owned_message);
      const built = await buildComponents(
        args.components,
        args.modals,
        context.saveModal,
      );
      if (args.components_v2 && args.content) {
        throw new DiscordToolError(
          'V2 messages use text display components instead of content.',
        );
      }
      await editMessage({
        ...request,
        body: {
          ...(args.content !== undefined && { content: args.content }),
          allowedMentions: mentionsDisabled,
          ...(built && { components: built }),
          ...(args.components_v2 && { flags: 32_768 }),
        },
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
      return summarizeMessage(
        await getChannelMessage({
          channel: resolved.channelId,
          message: resolved.messageId ?? args.message,
        }),
        resolved.guildId,
        resolved.channelId,
      );
    },
  }),
  discord_recent_messages: tool({
    description:
      'Read messages from a channel the bot can access, newest first. Optionally navigate before, after, or around a message ID. Use only when needed for the request.',
    schema: z.strictObject({
      channel,
      limit,
      before: messageIdSchema.optional(),
      after: messageIdSchema.optional(),
      around: messageIdSchema.optional(),
    }),
    execute: async (context, args) => {
      if ([args.before, args.after, args.around].filter(Boolean).length > 1) {
        throw new DiscordToolError('Use only one of before, after, or around.');
      }
      const resolved = await resolveChannel(context, args.channel);
      const messages = await getChannelMessages({
        channel: resolved.channelId,
        params: {
          limit: args.limit,
          ...(args.before
            ? { before: args.before }
            : args.after
              ? { after: args.after }
              : args.around
                ? { around: args.around }
                : resolved.channelId === context.currentChannel &&
                    !context.scheduled
                  ? { before: context.triggeringMessage }
                  : {}),
        },
      });
      return messages.map((message) =>
        summarizeMessage(message, resolved.guildId, resolved.channelId),
      );
    },
  }),
  discord_list_channels: tool({
    description:
      'List channels in the current server that the bot can view, optionally filtering by name.',
    schema: z.strictObject({ query: z.string().max(100).optional() }),
    execute: async (context, args) => {
      const channels = await getGuildChannels({ guild: context.guildId });
      return channels
        .filter(
          (entry) =>
            !args.query ||
            (entry.name ?? '').toLowerCase().includes(args.query.toLowerCase()),
        )
        .slice(0, 100)
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          type: entry.type,
          parent_id: 'parentId' in entry ? entry.parentId : null,
          topic: entry.topic ?? null,
        }));
    },
  }),
  discord_search_messages: tool({
    description:
      'Search messages in the current server. Use history around a result to read its context.',
    schema: z.strictObject({
      query: z.string().min(1).max(1024),
      channel_id: messageIdSchema.optional(),
      author_id: messageIdSchema.optional(),
      limit,
    }),
    execute: async (context, args) => {
      const result = await searchGuildMessages({
        guild: context.guildId,
        params: {
          content: args.query,
          limit: args.limit,
          ...(args.channel_id && { channelId: [args.channel_id] }),
          ...(args.author_id && { authorId: [args.author_id] }),
        },
      });
      if (!Array.isArray(result.messages)) {
        throw new DiscordToolError(
          'Discord search is not ready; try again later.',
        );
      }
      return {
        total_results: result.totalResults,
        messages: result.messages
          .flat()
          .map((entry) =>
            summarizeMessage(entry, context.guildId, entry.channelId),
          ),
      };
    },
  }),
  discord_list_threads: tool({
    description:
      'List active threads in the server, or archived public threads in a specified channel.',
    schema: z.strictObject({
      channel,
      archived: z.boolean().default(false),
      limit,
    }),
    execute: async (context, args) => {
      if (args.archived) {
        const resolved = await resolveChannel(context, args.channel);
        const result = await listPublicArchivedThreads({
          channel: resolved.channelId,
          params: { limit: args.limit },
        });
        return {
          threads: result.threads.map((entry) => ({
            id: entry.id,
            name: entry.name,
            parent_id: entry.parentId,
          })),
          has_more: result.hasMore,
        };
      }
      const result = await listActiveGuildThreads({ guild: context.guildId });
      const resolved = args.channel
        ? await resolveChannel(context, args.channel)
        : undefined;
      const threads = result.threads.filter(
        (entry) => !resolved || entry.parentId === resolved.channelId,
      );
      return {
        threads: threads.slice(0, args.limit).map((entry) => ({
          id: entry.id,
          name: entry.name,
          parent_id: entry.parentId,
        })),
        has_more: threads.length > args.limit,
      };
    },
  }),
  discord_get_channel: tool({
    description:
      'Read the name and topic of a text channel the bot can access.',
    schema: z.strictObject({ channel }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      return {
        id: resolved.channelId,
        name: resolved.metadata.name,
        topic: resolved.metadata.topic ?? null,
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
        messages: pins.items.map(({ message }) =>
          summarizeMessage(message, resolved.guildId, resolved.channelId),
        ),
        has_more: pins.hasMore,
      };
    },
  }),
  discord_add_reaction: tool({
    description:
      'Add the bot’s reaction to the triggering message or a specified message in the current channel.',
    schema: reactionSchema,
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
    schema: reactionSchema,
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

export const discordTools: Anthropic.Beta.Agents.BetaManagedAgentsCustomToolParams[] =
  [
    ...Object.entries(tools).map(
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
    ),
    {
      type: 'custom',
      name: 'discord_start_typing',
      description:
        'Show a typing indicator in the current channel while preparing a message. Call once when you decide to write a reply. It stops when the turn ends.',
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      permission_policy: { type: 'always_allow' },
    },
  ];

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
