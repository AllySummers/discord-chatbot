/* oxlint-disable vitest/no-conditional-in-test -- route mocked HTTP requests */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import { discordTools, type ToolContext } from '../src/discord-tools';
import { configureDiscord } from '../src/discordkit-rest';

const context = () => {
  configureDiscord('test');
  return {
    guildId: '100000000000000001',
    currentChannel: '100000000000000002',
    triggeringMessage: '100000000000000003',
    ensureActive: vi.fn<() => void>(),
    callId: 'test-call',
    botId: '100000000000000004',
    userId: '100000000000000005',
    scheduled: false,
    saveModal: vi.fn<() => Promise<void>>(),
    createMemeboatMeme: vi.fn<ToolContext['createMemeboatMeme']>(),
    readFile: vi.fn<ToolContext['readFile']>(),
    saveAttachments: vi.fn<ToolContext['saveAttachments']>(),
    schedules: {
      create: vi.fn<() => Promise<unknown>>(),
      list: vi.fn<() => Promise<unknown>>(),
      cancel: vi.fn<() => Promise<boolean>>(),
    },
  };
};

// Calls a tool as the model would, without the receipts `Executions` adds.
const runTool = async (name: string, input: unknown, ctx = context()) =>
  discordTools((call) => call.definition.run(ctx, call.input))[name]!.execute!(
    input,
    { toolCallId: 'test-call', messages: [], context: {} },
  );

const channelLookup = /\/channels\/\d+$/;
const channel = () =>
  Response.json({
    id: '100000000000000002',
    type: 0,
    guild_id: '100000000000000001',
  });
const posts = (fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) =>
  fetchMock.mock.calls
    .filter(
      ([url, init]) =>
        init?.method === 'POST' && String(url).endsWith('/messages'),
    )
    .map(([, init]) => init);

const attachment = (fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) =>
  (posts(fetchMock)[0]!.body as FormData).get('files[0]') as File;

// Serves the channel check and accepts any message.
const serveDiscord = () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async (input) =>
      channelLookup.test(String(input))
        ? channel()
        : Response.json({ id: '100000000000000004' }),
    );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

// Serves a meme image, MemeGen's create request and the Discord calls around it.
const serveMeme = (imageUrl: string, type: string) => {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = String(input);
    if (url === 'https://api.memegen.link/images') {
      return Response.json({ url: imageUrl });
    }
    if (url === imageUrl) {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': type },
      });
    }
    return channelLookup.test(url)
      ? channel()
      : Response.json({ id: '100000000000000004' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const messageId = '100000000000000006';
// Serves the channel check and one message in the given channel.
const serveMessage = (
  attachments: unknown[],
  channelId: string,
  poll?: unknown,
) =>
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockImplementation(async (input) =>
      channelLookup.test(String(input))
        ? channel()
        : Response.json({
            id: messageId,
            channel_id: channelId,
            author: { id: '100000000000000005', username: 'someone' },
            content: '',
            attachments,
            poll,
          }),
    ),
  );

describe('Discord tools', () => {
  afterEach(() => {
    discord.clearSession();
    vi.unstubAllGlobals();
  });

  it('uses a filename matching the downloaded image type', async () => {
    const fetchMock = serveMeme(
      'https://api.memegen.link/image.jpg',
      'image/jpeg',
    );
    await runTool('meme_generate', {
      template_id: 'test',
      text: ['hello'],
      extension: 'jpg',
    });
    expect(attachment(fetchMock).name).toBe('meme.jpg');
  });

  it('attaches a Memeboat meme and keeps Discord fields out of its request', async () => {
    const imageUrl = 'https://memebo.at/api/og-image/test.webp';
    const fetchMock = serveMeme(imageUrl, 'image/webp');
    const ctx = context();
    ctx.createMemeboatMeme.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ imageUrl }) }],
    });
    const meme = { template: 'skibidi', texts: ['hello'] };
    await runTool('memeboat_create_meme', { ...meme, caption: 'look' }, ctx);
    expect(ctx.createMemeboatMeme).toHaveBeenCalledWith(meme);
    expect(attachment(fetchMock).name).toBe('meme.webp');
  });

  it.each([
    ['Meme generation failed: Rate limited', 'Rate limited', true],
    [
      'unexpected image URL',
      '{"imageUrl":"https://example.com/a.webp"}',
      false,
    ],
  ])('posts nothing after "%s"', async (message, text, isError) => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const ctx = context();
    ctx.createMemeboatMeme.mockResolvedValue({
      isError,
      content: [{ type: 'text', text }],
    });
    const meme = { template: 'skibidi', texts: ['hello'] };
    await expect(runTool('memeboat_create_meme', meme, ctx)).rejects.toThrow(
      message,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends replies with stable nonces and suppresses scheduled mentions', async () => {
    const fetchMock = serveDiscord();
    const reply = { content: 'hello', reply_to: '100000000000000003' };
    await runTool('discord_send_message', reply);
    await runTool('discord_send_message', reply, {
      ...context(),
      scheduled: true,
    });
    const [first, second] = posts(fetchMock).map((init) =>
      JSON.parse(init?.body as string),
    );
    expect(first.allowed_mentions).toEqual({
      parse: ['users'],
      replied_user: false,
    });
    expect(second.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(first.message_reference).toEqual({
      message_id: reply.reply_to,
      fail_if_not_exists: true,
    });
    expect(second.message_reference).toEqual(first.message_reference);
    expect(first.nonce).toBe(second.nonce);
    expect(first.enforce_nonce).toBe(true);
  });

  it('attaches files under their own names without needing text', async () => {
    const fetchMock = serveDiscord();
    const ctx = context();
    const sizes = new Map([
      ['sandbox:/root/chart.png', 1],
      ['/workspace/data.csv', 2],
    ]);
    ctx.readFile.mockImplementation(
      async (path) => new ArrayBuffer(sizes.get(path)!),
    );
    const files = [...sizes.keys()];
    await runTool('discord_send_message', { files }, ctx);
    const body = posts(fetchMock)[0]!.body as FormData;
    const sent = [body.get('files[0]'), body.get('files[1]')] as File[];
    expect(sent.map(({ name, size }) => [name, size])).toEqual([
      ['chart.png', 1],
      ['data.csv', 2],
    ]);
  });

  it('posts a native poll', async () => {
    const fetchMock = serveDiscord();
    await runTool('discord_create_poll', {
      question: 'Lunch?',
      answers: [
        { text: 'Pizza', emoji: '🍕' },
        { text: 'Soup', emoji: '<:soup:100000000000000007>' },
        { text: 'Neither' },
      ],
      multi_select: true,
    });
    const body = JSON.parse(posts(fetchMock)[0]!.body as string);
    expect(body.poll).toEqual({
      question: { text: 'Lunch?' },
      answers: [
        { poll_media: { text: 'Pizza', emoji: { name: '🍕' } } },
        {
          poll_media: { text: 'Soup', emoji: { id: '100000000000000007' } },
        },
        { poll_media: { text: 'Neither' } },
      ],
      duration: 24,
      allow_multiselect: true,
    });
  });

  it.each([
    ['counts missing answers as zero', [{ id: 2, count: 3 }], [0, 3]],
    ['does not mistake unknown results for no votes', undefined, [null, null]],
  ])('reads poll votes: %s', async (_name, counts, votes) => {
    serveMessage([], '100000000000000002', {
      question: { text: 'Lunch?' },
      answers: ['Pizza', 'Soup'].map((text, index) => ({
        answer_id: index + 1,
        poll_media: { text },
      })),
      expiry: '2026-12-27T00:00:00+00:00',
      allow_multiselect: false,
      ...(counts && {
        results: { is_finalized: true, answer_counts: counts },
      }),
    });
    await expect(
      runTool('discord_get_message', { message: messageId }),
    ).resolves.toMatchObject({
      poll: {
        question: 'Lunch?',
        answers: [
          { text: 'Pizza', votes: votes[0] },
          { text: 'Soup', votes: votes[1] },
        ],
        results_final: counts !== undefined,
      },
    });
  });

  it.each([
    ['its own', '100000000000000004', true],
    ["someone else's", '100000000000000005', false],
  ])('ends a poll early only if it is %s', async (_name, author, ends) => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        id: messageId,
        channel_id: '100000000000000002',
        author: { id: author, username: 'author' },
        content: '',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const [outcome] = await Promise.allSettled([
      runTool('discord_end_poll', { owned_message: messageId }),
    ]);
    expect(outcome.status).toBe(ends ? 'fulfilled' : 'rejected');
    const ended = fetchMock.mock.calls.filter(
      ([url, init]) =>
        init?.method === 'POST' &&
        String(url).endsWith(
          `/channels/100000000000000002/polls/${messageId}/expire`,
        ),
    );
    expect(ended).toHaveLength(ends ? 1 : 0);
  });

  it('downloads the attachments of an earlier message', async () => {
    const file = {
      id: '100000000000000007',
      filename: 'image.png',
      size: 5,
      url: 'https://cdn.discordapp.com/attachments/1/2/image.png?ex=secret',
    };
    serveMessage(
      [{ ...file, content_type: 'image/png', proxy_url: file.url }],
      '100000000000000002',
    );
    const ctx = context();
    const saved = [{ filename: 'image.png', path: '/workspace/image.png' }];
    ctx.saveAttachments.mockResolvedValue(saved);

    await expect(
      runTool('discord_get_attachments', { message: messageId }, ctx),
    ).resolves.toEqual(saved);
    expect(ctx.saveAttachments).toHaveBeenCalledWith(messageId, [
      { ...file, content_type: 'image/png' },
    ]);
  });

  it.each([
    ['no attachments', '100000000000000002', []],
    ['outside the requested channel', '100000000000000009', [{}]],
  ])('downloads nothing: %s', async (error, channelId, attachments) => {
    serveMessage(attachments, channelId);
    const ctx = context();
    await expect(
      runTool('discord_get_attachments', { message: messageId }, ctx),
    ).rejects.toThrow(error);
    expect(ctx.saveAttachments).not.toHaveBeenCalled();
  });

  it('sends nothing when the files are too large together', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const ctx = context();
    ctx.readFile.mockResolvedValue(new ArrayBuffer(11 * 1024 * 1024));
    await expect(
      runTool('discord_send_message', { files: ['/a', '/b', '/c'] }, ctx),
    ).rejects.toThrow('larger than 20 MiB in total');
    expect(ctx.readFile).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels an oversized image stream before posting to Discord', async () => {
    const cancel = vi.fn<() => void>();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(5 * 1024 * 1024));
      },
      cancel,
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        String(input) === 'https://api.memegen.link/images'
          ? Response.json({ url: 'https://api.memegen.link/image.png' })
          : new Response(stream, { headers: { 'content-type': 'image/png' } }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      runTool('meme_generate', {
        template_id: 'test',
        text: ['hello'],
      }),
    ).rejects.toThrow('too large');
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads another channel by link', async () => {
    const other = '100000000000000008';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        channelLookup.test(String(input)) ? channel() : Response.json([]),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      runTool('discord_recent_messages', {
        channel: `https://discord.com/channels/100000000000000001/${other}`,
      }),
    ).resolves.toEqual([]);
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain(
      `/channels/${other}/messages`,
    );
  });

  it('works in private threads but not in other servers', async () => {
    const serve = (guildId: string) =>
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockImplementation(async () =>
          Response.json({
            id: '100000000000000002',
            type: 12,
            guild_id: guildId,
            name: 'secret plans',
          }),
        ),
      );
    serve('100000000000000001');
    await expect(runTool('discord_get_channel', {})).resolves.toMatchObject({
      name: 'secret plans',
    });
    serve('100000000000000009');
    await expect(runTool('discord_get_channel', {})).rejects.toThrow(
      'outside this server',
    );
  });
});
