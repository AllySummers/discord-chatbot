import { basename } from 'node:path';
import {
  ChannelType,
  createMessage,
  createReaction,
  deleteMessage,
  deleteOwnReaction,
  editMessage,
  endPoll,
  getChannel,
  getChannelMessage,
  getChannelMessages,
  getChannelPins,
  getGuildChannels,
  listActiveGuildThreads,
  listPublicArchivedThreads,
  searchGuildMessages,
  triggerTypingIndicator,
  type Message,
} from '@discordkit/client';
import { jsonSchema, tool as aiTool, type JSONSchema7, type ToolSet } from 'ai';
import * as z from 'zod';
import { MAX_FILE_BYTES, readUpTo } from './attachments';
import {
  buildComponents,
  componentsSchema,
  modalsSchema,
  type StoredModal,
} from './components';
import { DiscordToolError } from './discordkit-rest';
import { snowflakePattern, type Attachment } from './policy';
import type { ScheduledTask } from './scheduling';

const discordLink =
  /^https:\/\/discord\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?$/;
const threadTypes = new Set<ChannelType>([
  ChannelType.ANNOUNCEMENT_THREAD,
  ChannelType.PUBLIC_THREAD,
  ChannelType.PRIVATE_THREAD,
]);
const channelMention = /^<#(\d{17,20})>$/;
const channel = z
  .string()
  .refine(
    (id) =>
      snowflakePattern.test(id) ||
      channelMention.test(id) ||
      discordLink.test(id),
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

export interface ToolContext {
  guildId: string;
  currentChannel: string;
  ensureActive: () => void;
  triggeringMessage: string;
  botId: string;
  callId: string;
  saveModal: (id: string, modal: StoredModal) => Promise<void>;
  /** Returns an MCP tool result whose first text block is the meme as JSON. */
  createMemeboatMeme: (meme: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  }>;
  /** Reads a file from the workspace or the sandbox. */
  readFile: (path: string) => Promise<ArrayBuffer>;
  /** Downloads files. The result has paths or errors, never Discord URLs. */
  saveAttachments: (
    messageId: string,
    attachments: Attachment[],
  ) => Promise<unknown>;
  schedules: {
    create: (task: ScheduledTask, at: string) => Promise<unknown>;
    list: () => Promise<unknown>;
    cancel: (id: string, userId: string) => Promise<boolean>;
  };
  userId: string;
  scheduled: boolean;
}

const messageIdSchema = z.string().regex(snowflakePattern);
const messageOrLink = z
  .string()
  .refine(
    (id) => snowflakePattern.test(id) || Boolean(discordLink.exec(id)?.at(3)),
    { error: 'Provide a valid message ID or Discord message link.' },
  )
  .describe('Message ID or Discord message link.');
const content = z.string().trim().min(1).max(1800);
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
  needsTyping?: boolean;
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
  for (const value of [channelInput, message]) {
    const link = value && discordLink.exec(value);
    if (link && link[1] !== context.guildId) {
      throw new DiscordToolError('Links must be in this server.');
    }
  }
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
  if (!('guildId' in metadata) || metadata.guildId !== context.guildId) {
    throw new DiscordToolError('Channel outside this server.');
  }
  return { channelId, messageId, metadata, guildId: context.guildId };
};

const checkMessageScope = (
  entry: Message,
  guildId: string,
  channelId: string,
) => {
  if (
    entry.channelId !== channelId ||
    ('guildId' in entry && entry.guildId !== guildId)
  ) {
    throw new DiscordToolError(
      'Discord returned a message outside the requested channel.',
    );
  }
};

/** Discord's own tally, which is approximate until the results are final. */
const summarizePoll = ({
  question,
  answers,
  allowMultiselect,
  expiry,
  results,
}: NonNullable<Message['poll']>) => ({
  question: question.text,
  answers: answers.map(({ answerId, pollMedia }) => ({
    text: pollMedia.text,
    // Discord lists only answers with votes, or sends no results if unknown.
    votes: results
      ? (results.answerCounts.find(({ id }) => id === answerId)?.count ?? 0)
      : null,
  })),
  multi_select: allowMultiselect,
  ends_at: expiry,
  results_final: results?.isFinalized ?? false,
});

const summarizeMessage = (
  entry: Message,
  guildId: string,
  channelId: string,
) => {
  checkMessageScope(entry, guildId, channelId);
  return {
    id: entry.id,
    author: entry.author.globalName ?? entry.author.username,
    author_id: entry.author.id,
    text: entry.content.slice(0, 1800),
    truncated: entry.content.length > 1800,
    reply_to:
      entry.messageReference?.channelId === channelId
        ? entry.messageReference.messageId
        : null,
    attachments: (entry.attachments ?? [])
      .slice(0, 10)
      .map(({ filename, contentType, size }) => ({
        filename,
        content_type: contentType,
        size,
      })),
    embeds: (entry.embeds ?? []).slice(0, 5).map(({ title, description }) => ({
      title,
      description: description?.slice(0, 1000),
    })),
    reactions: (entry.reactions ?? [])
      .slice(0, 10)
      .map((reaction) => ({ emoji: reaction.emoji, count: reaction.count })),
    ...(entry.poll && { poll: summarizePoll(entry.poll) }),
    timestamp: entry.timestamp,
    url: `https://discord.com/channels/${guildId}/${channelId}/${entry.id}`,
  };
};

const fetchMessage = async (
  context: ToolContext,
  args: { channel?: string; message: string },
) => {
  const {
    channelId,
    guildId,
    messageId = args.message,
  } = await resolveChannel(context, args.channel, args.message);
  const entry = await getChannelMessage({
    channel: channelId,
    message: messageId,
  });
  checkMessageScope(entry, guildId, channelId);
  return entry;
};

const nonceForCall = async (callId: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(callId)),
    ),
  )
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

const sendMessage = async (
  context: ToolContext,
  // Discordkit's types leave out polls, but it sends them all the same.
  body: Parameters<typeof createMessage>[0]['body'] & { poll?: object },
  replyTo?: string,
) => {
  const nonce = await nonceForCall(context.callId);
  context.ensureActive();
  const messageBody = {
    ...body,
    allowedMentions: context.scheduled
      ? mentionsDisabled
      : { parse: ['users' as const], repliedUser: false },
    nonce,
    enforceNonce: true,
    ...(replyTo && {
      messageReference: { messageId: replyTo, failIfNotExists: true },
    }),
  };
  return createMessage({ channel: context.currentChannel, body: messageBody });
};

const checkOwnedMessage = async (context: ToolContext, message: string) => {
  const request = { channel: context.currentChannel, message };
  const existing = await getChannelMessage(request);
  if (
    existing.author.id !== context.botId ||
    existing.channelId !== context.currentChannel
  ) {
    throw new DiscordToolError(
      'Only this bot’s own messages in the current channel can be changed.',
    );
  }
  return request;
};

// Builds the fields shared by new and edited messages.
const messageLayout = async (
  context: ToolContext,
  args: {
    content?: string;
    components?: z.output<typeof componentsSchema>;
    components_v2?: boolean;
    modals?: z.output<typeof modalsSchema>;
  },
) => {
  const components = await buildComponents(
    args.components,
    args.modals,
    context.saveModal,
  );
  if (args.components_v2 && args.content) {
    throw new DiscordToolError(
      'V2 messages use text display components instead of content.',
    );
  }
  return {
    ...(components && { components }),
    // Discord's IS_COMPONENTS_V2 message flag.
    ...(args.components_v2 && { flags: 32_768 }),
  };
};

const readFiles = async (context: ToolContext, paths: string[]) => {
  const files: Array<{ filename: string; content: Blob }> = [];
  let total = 0;
  for (const path of paths) {
    let bytes: ArrayBuffer;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one at a time to bound memory
      bytes = await context.readFile(path);
    } catch (error) {
      throw new DiscordToolError(
        `Nothing was sent. Could not read ${path}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    total += bytes.byteLength;
    // Discord allows 25 MiB for the whole request.
    if (total > MAX_FILE_BYTES) {
      throw new DiscordToolError(
        'Nothing was sent. The files are larger than 20 MiB in total.',
      );
    }
    files.push({
      filename: basename(path),
      content: new Blob([bytes]),
    });
  }
  return files;
};

const changeReaction =
  (change: typeof createReaction | typeof deleteOwnReaction) =>
  async (context: ToolContext, args: z.output<typeof reactionSchema>) => {
    const target = args.target_message ?? context.triggeringMessage;
    context.ensureActive();
    await change({
      channel: context.currentChannel,
      message: target,
      emoji: encodeURIComponent(args.emoji),
    });
    return { emoji: args.emoji, message_id: target };
  };

const getMemeTemplates = async (path: string, failure: string) => {
  const response = await fetch(`https://api.memegen.link/templates${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new DiscordToolError(`${failure} (${response.status}).`);
  }
  return response.json();
};

const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const memeOrigins = new Set(['https://api.memegen.link', 'https://memebo.at']);

// Download a generated meme from its service and attach it.
const postMeme = async (
  context: ToolContext,
  url: string,
  args: { caption?: string; reply_to?: string },
) => {
  const imageUrl = new URL(url);
  if (
    !memeOrigins.has(imageUrl.origin) ||
    imageUrl.username ||
    imageUrl.password
  ) {
    throw new DiscordToolError('Meme API returned an unexpected image URL.');
  }
  context.ensureActive();
  const imageResponse = await fetch(imageUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const imageType = imageResponse.headers.get('content-type')?.split(';')[0];
  if (!imageResponse.ok || !imageType?.startsWith('image/')) {
    throw new DiscordToolError('Could not download the generated meme image.');
  }
  const image = await readUpTo(imageResponse, 8 * 1024 * 1024);
  if (!image?.byteLength) {
    throw new DiscordToolError(
      'Generated meme image is empty or too large to attach.',
    );
  }
  const sent = await sendMessage(
    context,
    {
      ...(args.caption && { content: args.caption }),
      files: [
        {
          filename: `meme.${imageExtensions[imageType] ?? 'bin'}`,
          content: new Blob([image], { type: imageType }),
          contentType: imageType,
        },
      ],
    },
    args.reply_to,
  );
  return { message_id: sent.id, image_url: imageUrl.href };
};

/** Polls take a custom emoji's ID alone, or a Unicode emoji as its name. */
const pollEmoji = (value: string) =>
  customEmoji.test(value) ? { id: value.split(':').at(1) } : { name: value };

const tools = {
  discord_start_typing: tool({
    description:
      'Show the typing indicator in this channel. You MUST call this before every discord_send_message, discord_create_poll, meme_generate or memeboat_create_meme call; each one fails unless you have called this since the last. Call it on its own as soon as you decide to send something, before writing the message or captions.',
    schema: z.strictObject({}),
    execute: async (context) => {
      await triggerTypingIndicator({ channel: context.currentChannel });
      return { started: true };
    },
  }),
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
    execute: async (context) => context.schedules.list(),
  }),
  discord_schedule_cancel: tool({
    description:
      'Cancel a scheduled action created by the requesting user in this channel.',
    schema: z.strictObject({ id: z.string().min(1).max(100) }),
    write: true,
    execute: async (context, args) => ({
      cancelled: await context.schedules.cancel(args.id, context.userId),
    }),
  }),
  discord_send_message: tool({
    description:
      'Send a message to the current channel. You MUST call discord_start_typing first, every time. Supply reply_to to reply inline to a specific message in that channel.',
    schema: z.strictObject({
      content: content.optional(),
      files: z
        .array(z.string().min(1).max(1000))
        .min(1)
        .max(10)
        .optional()
        .describe(
          'Paths of files to attach, up to 20 MiB in total. Paths start with "/workspace/", or "sandbox:/" for the sandbox, such as "sandbox:/root/chart.png".',
        ),
      reply_to: messageIdSchema.optional(),
      components: componentsSchema,
      components_v2: z.boolean().optional(),
      modals: modalsSchema,
    }),
    write: true,
    needsTyping: true,
    execute: async (context, args) => {
      const layout = await messageLayout(context, args);
      if (!args.content && !layout.components?.length && !args.files) {
        throw new DiscordToolError('Provide content, components or files.');
      }
      const files = args.files && (await readFiles(context, args.files));
      const sent = await sendMessage(
        context,
        {
          ...(args.content && { content: args.content }),
          ...(files && { files }),
          ...layout,
        },
        args.reply_to,
      );
      return { message_id: sent.id };
    },
  }),
  discord_create_poll: tool({
    description:
      'Post a native Discord poll in the current channel. You MUST call discord_start_typing first, every time. Discord counts the votes and posts the results when the poll ends. Polls cannot be edited, but discord_end_poll ends one early. To read the votes at any time, use discord_get_message with the returned message_id.',
    schema: z.strictObject({
      question: z.string().trim().min(1).max(300),
      answers: z
        .array(
          z.strictObject({
            text: z.string().trim().min(1).max(55),
            emoji: emoji.optional(),
          }),
        )
        .min(2)
        .max(10),
      hours: z
        .int()
        .min(1)
        .max(768)
        .default(24)
        .describe(
          'How long the poll stays open, in whole hours up to 32 days. For less than an hour, use 1 and schedule an agent task to end it.',
        ),
      multi_select: z
        .boolean()
        .default(false)
        .describe('Let people choose more than one answer.'),
      reply_to: messageIdSchema.optional(),
    }),
    write: true,
    needsTyping: true,
    execute: async (context, args) => {
      const sent = await sendMessage(
        context,
        {
          poll: {
            question: { text: args.question },
            answers: args.answers.map((answer) => ({
              poll_media: {
                text: answer.text,
                ...(answer.emoji && { emoji: pollEmoji(answer.emoji) }),
              },
            })),
            duration: args.hours,
            allow_multiselect: args.multi_select,
          },
        },
        args.reply_to,
      );
      return { message_id: sent.id };
    },
  }),
  discord_end_poll: tool({
    description:
      'End a poll previously posted by this bot in the current channel, before its time is up. Discord then posts the results. This cannot be undone.',
    schema: z.strictObject({ owned_message: messageIdSchema }),
    write: true,
    execute: async (context, args) => {
      const request = await checkOwnedMessage(context, args.owned_message);
      context.ensureActive();
      await endPoll(request);
      return { message_id: args.owned_message };
    },
  }),
  meme_search_templates: tool({
    description:
      'Search MemeGen templates by name, keyword, or example text. Use this before making a meme to choose a format that fits the joke. Results include template ID, name, line count, keywords, styles, and example captions.',
    schema: z.strictObject({
      query: z.string().trim().min(1).max(100),
    }),
    execute: async (_context, args) => {
      const templates: unknown = await getMemeTemplates(
        `?filter=${encodeURIComponent(args.query)}`,
        'Meme template search failed',
      );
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
    execute: async (_context, args) =>
      getMemeTemplates(
        `/${encodeURIComponent(args.template_id)}`,
        'Meme template lookup failed',
      ),
  }),
  meme_generate: tool({
    description:
      'Generate a meme from a MemeGen template and attach the image to the current channel. You MUST call discord_start_typing first, every time. Search templates first and choose one whose example caption structure fits the joke. Use the template line count and put text lines in order. Optional style must be supported by that template.',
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
    needsTyping: true,
    execute: async (context, args) => {
      const response = await fetch('https://api.memegen.link/images', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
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
      return postMeme(context, result.url, args);
    },
  }),
  memeboat_create_meme: tool({
    description:
      'Generate a meme from a Memeboat template and attach the image to the current channel. You MUST call discord_start_typing first, every time. Find the template with tool_memeboat_search_meme_templates, use its suggested caption count and put captions in order. This also publishes a public web page showing the captions.',
    schema: z.strictObject({
      template: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe('Template slug from the Memeboat search.'),
      texts: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
      style: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .optional()
        .describe("One of the template's availableStyles."),
      layout: z.enum(['default', 'top']).optional(),
      font: z.string().trim().min(1).max(80).optional(),
      effects: z
        .array(z.string().trim().min(1).max(40))
        .max(3)
        .optional()
        .describe(
          'Picture effects, such as deep-fry, nuked, needs-more-jpeg, bulge, swirl, vaporwave, glitch or vhs.',
        ),
      wide: z
        .int()
        .min(1)
        .max(3)
        .optional()
        .describe('Stretch the picture sideways, from 1 to 3.'),
      caption: content
        .optional()
        .describe('Optional message to send with the meme.'),
      reply_to: messageIdSchema.optional(),
    }),
    write: true,
    needsTyping: true,
    execute: async (context, { caption, reply_to, ...meme }) => {
      const result = await context.createMemeboatMeme(meme);
      const text = result.content[0]?.text;
      if (result.isError || !text) {
        throw new DiscordToolError(
          `Meme generation failed: ${text?.slice(0, 300) ?? 'no image link returned'}`,
        );
      }
      const { imageUrl } = JSON.parse(text);
      return postMeme(context, imageUrl, { caption, reply_to });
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
      const layout = await messageLayout(context, args);
      context.ensureActive();
      await editMessage({
        ...request,
        body: {
          ...(args.content !== undefined && { content: args.content }),
          allowedMentions: mentionsDisabled,
          ...layout,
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
      const request = await checkOwnedMessage(context, args.owned_message);
      context.ensureActive();
      await deleteMessage(request);
      return { message_id: args.owned_message };
    },
  }),
  discord_get_message: tool({
    description:
      'Read one message in any channel you can see, including the votes so far if it has a poll. Prefer a message link if supplied.',
    schema: z.strictObject({ channel, message: messageOrLink }),
    execute: async (context, args) => {
      const entry = await fetchMessage(context, args);
      return summarizeMessage(entry, context.guildId, entry.channelId);
    },
  }),
  discord_get_attachments: tool({
    description:
      'Download the files attached to an earlier message in any channel you can see, or retry ones that failed. Each result has a path or an error. Open `/workspace/` paths with `read`, and use `sandbox_exec` on `sandbox:/` ones.',
    schema: z.strictObject({ channel, message: messageOrLink }),
    execute: async (context, args) => {
      const entry = await fetchMessage(context, args);
      if (!entry.attachments?.length) {
        throw new DiscordToolError('That message has no attachments.');
      }
      context.ensureActive();
      return context.saveAttachments(
        entry.id,
        entry.attachments
          .slice(0, 10)
          .map(({ id, filename, size, url, contentType }) => ({
            id,
            filename: filename.slice(0, 256),
            size,
            url,
            content_type: contentType,
          })),
      );
    },
  }),
  discord_recent_messages: tool({
    description:
      'Read messages in any channel you can see, newest first. Optionally navigate before, after, or around a message ID. Use only when needed for the request.',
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
      'List the channels you can see in this server, optionally filtering by name.',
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
          topic: entry.topic ?? null,
        }));
    },
  }),
  discord_search_messages: tool({
    description:
      'Search the current channel, or another one you can see. Use history around a result to read its context.',
    schema: z.strictObject({
      query: z.string().min(1).max(1024),
      channel_id: messageIdSchema.optional(),
      author_id: messageIdSchema.optional(),
      limit,
    }),
    execute: async (context, args) => {
      const { channelId } = await resolveChannel(context, args.channel_id);
      const result = await searchGuildMessages({
        guild: context.guildId,
        params: {
          content: args.query,
          limit: args.limit,
          channelId: [channelId],
          ...(args.author_id && { authorId: [args.author_id] }),
        },
      });
      if (!Array.isArray(result.messages)) {
        throw new DiscordToolError(
          'Discord search is not ready; try again later.',
        );
      }
      const messages = result.messages
        .flat()
        .filter((entry) => entry.channelId === channelId)
        .slice(0, args.limit)
        .map((entry) => summarizeMessage(entry, context.guildId, channelId));
      return { messages, returned: messages.length };
    },
  }),
  discord_list_threads: tool({
    description:
      'List active threads, or archived public threads, under a channel you can see (default: current).',
    schema: z.strictObject({
      channel,
      archived: z.boolean().default(false),
      limit,
    }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      if (threadTypes.has(resolved.metadata.type)) {
        throw new DiscordToolError('Specify the parent channel, not a thread.');
      }
      const result = args.archived
        ? await listPublicArchivedThreads({
            channel: resolved.channelId,
            params: { limit: args.limit },
          })
        : await listActiveGuildThreads({ guild: context.guildId });
      const threads = result.threads.filter(
        (entry) =>
          entry.parentId === resolved.channelId &&
          entry.guildId === context.guildId,
      );
      return {
        threads: threads.slice(0, args.limit).map((entry) => ({
          id: entry.id,
          name: entry.name,
          parent_id: entry.parentId,
        })),
      };
    },
  }),
  discord_get_channel: tool({
    description: 'Read the name and topic of any channel you can see.',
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
      'Read pinned messages in any channel you can see, newest pin first.',
    schema: z.strictObject({ channel, limit }),
    execute: async (context, args) => {
      const resolved = await resolveChannel(context, args.channel);
      // The endpoint returns an object, despite the current package return type.
      const pins = z
        .object({
          items: z.array(
            z.object({
              message: z.custom<Message>(
                (value) =>
                  !!value &&
                  typeof value === 'object' &&
                  'channelId' in value &&
                  value.channelId === resolved.channelId,
              ),
            }),
          ),
          hasMore: z.boolean(),
        })
        .parse(
          await getChannelPins({
            channel: resolved.channelId,
            params: { limit: args.limit },
          }),
        );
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
    execute: changeReaction(createReaction),
  }),
  discord_remove_reaction: tool({
    description:
      'Remove the bot’s own reaction from a message in the current channel.',
    schema: reactionSchema,
    write: true,
    execute: changeReaction(deleteOwnReaction),
  }),
};

export interface DiscordCall {
  name: string;
  input: unknown;
  call: string;
  signal?: AbortSignal;
  definition: {
    write?: boolean;
    needsTyping?: boolean;
    run: (context: ToolContext, input: unknown) => Promise<unknown>;
  };
}

export const fixedMessageCall = (input: unknown): DiscordCall => ({
  name: 'discord_send_message',
  input,
  call: 'fixed',
  // Scheduled text is posted without the model, so nothing is being typed.
  definition: { ...tools.discord_send_message, needsTyping: false },
});

export const discordTools = (
  execute: (call: DiscordCall) => Promise<unknown>,
): ToolSet =>
  Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const { description, schema } = definition;
      // Advertise the input, not transformed emoji/defaults. `run` parses once.
      const input = z.toJSONSchema(schema, { io: 'input', target: 'draft-07' });
      delete input.$schema;
      return [
        name,
        aiTool({
          description,
          // Zod's general return type also allows older drafts with boolean exclusiveMaximum.
          inputSchema: jsonSchema(input as JSONSchema7),
          execute: (args, options) =>
            execute({
              name,
              definition,
              input: args,
              call: options.toolCallId,
              signal: options.abortSignal,
            }),
        }),
      ];
    }),
  );
