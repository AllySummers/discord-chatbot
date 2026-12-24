import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { discord, DiscordAPIError } from '@discordkit/client';
import { runDiscordTool } from '../src/discord-tools';

const guild = '100000000000000001';
const origin = '100000000000000002';
const target = '100000000000000003';
const trigger = '100000000000000004';
const message = '100000000000000005';
const channelUrl = `https://discord.com/channels/${guild}/${target}`;
const metadata = {
  id: target,
  guild_id: guild,
  type: 0,
  name: 'help',
  topic: 'Read the pins',
  permission_overwrites: [],
};
const entry = {
  id: message,
  author: { username: 'helper' },
  content: 'See the FAQ',
  timestamp: '2026-01-01T00:00:00Z',
};
const run = (
  name: string,
  args: object,
  callId: string | undefined = 'test-call',
) =>
  runDiscordTool(
    {
      guildId: guild,
      currentChannel: origin,
      triggeringMessage: trigger,
      botId: origin,
      callId,
    },
    name,
    args,
  );

describe('Discord tools', () => {
  beforeAll(() => {
    discord.setToken('Bot token');
    discord.maxRetries = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('generates a meme and attaches the downloaded image', async () => {
    const image = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          url: 'https://api.memegen.link/images/aag/hello/world.png',
        }),
      )
      .mockResolvedValueOnce(
        new Response(image, { headers: { 'content-type': 'image/png' } }),
      )
      .mockResolvedValueOnce(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('meme_generate', {
        template_id: 'aag',
        text: ['hello', 'world'],
        caption: 'Meme time',
        reply_to: trigger,
      }),
    ).resolves.toEqual({
      message_id: message,
      image_url: 'https://api.memegen.link/images/aag/hello/world.png',
    });
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(
      '"template_id":"aag"',
    );
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(
      '"text":["hello","world"]',
    );
    const multipart = fetchMock.mock.calls[2]?.[1]?.body;
    expect(multipart).toBeInstanceOf(FormData);
    const payload = (multipart as FormData).get('payload_json');
    expect(payload).toBeTypeOf('string');
    expect(payload).toContain('Meme time');
    expect((multipart as FormData).getAll('payload_json')).toHaveLength(1);
    expect((multipart as FormData).get('files[0]')).toBeInstanceOf(Blob);
  });

  it('sends an attachment-only export without trimming or applying the chat length limit', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    const text = `["${'🦆'.repeat(2000)}"]\n`;
    await expect(
      run('discord_send_message', {
        attachments: [{ filename: 'history.json', text }],
      }),
    ).resolves.toEqual({ message_id: message });
    const form = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    const file = form.get('files[0]') as File;
    expect(JSON.parse(String(form.get('payload_json')))).toMatchObject({
      nonce: expect.stringMatching(/^[a-f0-9]{24}$/),
      enforce_nonce: true,
      allowed_mentions: { parse: ['users'], replied_user: false },
    });
    expect(
      JSON.parse(String(form.get('payload_json'))).content,
    ).toBeUndefined();
    expect(file.name).toBe('history.json');
    expect(file.type).toBe('application/json');
    await expect(file.text()).resolves.toBe(text);
  });

  describe('generated file attachments', () => {
    const output = {
      id: 'file_output',
      filename: 'report.pdf',
      size_bytes: 3,
      downloadable: true,
      scope: { type: 'session', id: 'session' },
    };
    const inaccessible = [
      { ...output, id: 'foreign', scope: { type: 'session', id: 'other' } },
      { ...output, id: 'upload', downloadable: false },
      { ...output, id: 'unscoped', scope: undefined },
    ];
    const pdf = { filename: output.filename };
    const page = (data: object[]) => ({ data, next_page: null });
    const binary = new Uint8Array([0, 255, 128]);
    const setup = () => {
      const list = vi
        .fn<() => Promise<ReturnType<typeof page>>>()
        .mockResolvedValue(page([output]));
      const download = vi
        .fn<(id: string) => Promise<Response>>()
        .mockImplementation(
          async () =>
            new Response(binary, {
              headers: { 'content-type': 'application/pdf' },
            }),
        );
      const client = {
        beta: { files: { list } },
        files: { download },
      } as unknown as Anthropic;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ id: message }));
      vi.stubGlobal('fetch', fetchMock);
      const send = (attachments: object[] = [pdf]) =>
        runDiscordTool(
          {
            guildId: guild,
            currentChannel: target,
            triggeringMessage: trigger,
            scheduled: true,
            outputSession: { client, id: 'session' },
          },
          'discord_send_message',
          { content: 'Files', reply_to: trigger, attachments },
        );
      return { list, download, fetchMock, send };
    };
    afterEach(() => vi.useRealTimers());

    it('waits for the scoped output, then uploads binary and text files in order as a reply', async () => {
      vi.useFakeTimers();
      const { list, download, fetchMock, send } = setup();
      list
        .mockResolvedValueOnce(page(inaccessible))
        .mockResolvedValueOnce(page([...inaccessible, output]));
      const pending = send([
        pdf,
        { filename: 'readme.txt', text: '  notes\n' },
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ message_id: message });
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({
          scope_id: 'session',
          betas: ['managed-agents-2026-04-01'],
        }),
      );
      expect(download).toHaveBeenCalledExactlyOnceWith(output.id);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `https://discord.com/api/v10/channels/${target}/messages`,
        expect.objectContaining({ method: 'POST' }),
      );
      const form = fetchMock.mock.calls[0]?.[1]?.body as FormData;
      expect(JSON.parse(String(form.get('payload_json')))).toMatchObject({
        content: 'Files',
        message_reference: { message_id: trigger, fail_if_not_exists: true },
        allowed_mentions: { parse: [], replied_user: false },
      });
      const first = form.get('files[0]') as File;
      const second = form.get('files[1]') as File;
      expect(first.name).toBe('report.pdf');
      expect(first.type).toBe('application/pdf');
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(binary);
      expect(second.name).toBe('readme.txt');
      await expect(second.text()).resolves.toBe('  notes\n');
    });

    it('does not download out-of-scope files or send a partial message when the output never appears', async () => {
      vi.useFakeTimers();
      const { list, download, fetchMock, send } = setup();
      list.mockResolvedValue(page(inaccessible));
      await Promise.all([
        expect(
          send([pdf, { filename: 'note.txt', text: 'note' }]),
        ).rejects.toThrow('not available yet'),
        vi.advanceTimersByTimeAsync(7000),
      ]);
      expect(list).toHaveBeenCalledTimes(4);
      expect(download).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects ambiguous names or over-budget outputs before downloading', async () => {
      const { list, download, fetchMock, send } = setup();
      list.mockResolvedValueOnce(
        page([output, { ...output, id: 'duplicate' }]),
      );
      await expect(send()).rejects.toThrow('Multiple outputs');
      const large = { ...output, size_bytes: 4 * 1024 * 1024 };
      list.mockResolvedValueOnce(
        page([large, { ...large, id: 'second', filename: 'second.pdf' }]),
      );
      await expect(
        send([
          pdf,
          { filename: 'second.pdf' },
          { filename: 'note.txt', text: 'x' },
        ]),
      ).rejects.toThrow('8 MiB');
      expect(download).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not send a file with mismatched downloaded size', async () => {
      const { download, fetchMock, send } = setup();
      download.mockResolvedValueOnce(new Response('bad size'));
      await expect(send()).rejects.toThrow('size mismatch');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('rejects invalid attachments before sending a message', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const file = { filename: 'a.txt', text: 'a' };
    const cases = [
      [{}, 'Provide content'],
      [{ attachments: [] }, 'Too small'],
      [
        { attachments: [{ ...file, filename: '../secret.txt' }] },
        'Invalid string',
      ],
      [{ attachments: [{ ...file, text: '' }] }, 'non-empty'],
      [
        { attachments: [{ ...file, url: 'https://example.com' }] },
        'Unrecognized key',
      ],
      [{ attachments: [file, file] }, 'unique'],
      [{ attachments: [file], components_v2: true }, 'components V2'],
      [{ attachments: [{ filename: file.filename }] }, 'unavailable'],
      [{ attachments: Array.from({ length: 11 }, () => file) }, 'Too big'],
      [
        { attachments: [{ ...file, text: 'é'.repeat(4 * 1024 * 1024 + 1) }] },
        '8 MiB',
      ],
    ] as const;
    for (const [args, error] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Evaluate each boundary case.
      await expect(run('discord_send_message', args)).rejects.toThrow(error);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates and cancels channel schedules for the requesting user', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const schedules = {
      create: vi.fn().mockResolvedValue({ id: 'schedule' }),
      list: vi.fn().mockResolvedValue([]),
      cancel: vi.fn().mockResolvedValue(true),
    };
    const context = {
      guildId: guild,
      currentChannel: origin,
      triggeringMessage: trigger,
      userId: message,
      callId: 'call',
      schedules,
    };
    await runDiscordTool(context, 'discord_schedule_create', {
      at: '2026-01-02T12:00:00-05:00',
      mode: 'message',
      content: 'Game night',
    });
    expect(schedules.create).toHaveBeenCalledWith(
      expect.objectContaining({
        creatorId: message,
        sourceMessageId: trigger,
        content: 'Game night',
      }),
      '2026-01-02T12:00:00-05:00',
    );
    await expect(
      runDiscordTool(context, 'discord_schedule_cancel', { id: 'schedule' }),
    ).resolves.toEqual({ cancelled: true });
    expect(schedules.cancel).toHaveBeenCalledWith('schedule', message);
    await expect(
      runDiscordTool(context, 'discord_schedule_create', {
        at: '2026-01-02T12:00:00',
        mode: 'agent',
        content: 'Check in',
      }),
    ).rejects.toThrow();
    vi.useRealTimers();
  });

  it('sends and validates native Discord component payloads', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_send_message', {
      content: 'Choose',
      components: [
        {
          type: 1,
          components: [{ type: 2, custom_id: 'join', label: 'Join', style: 3 }],
        },
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: 'game',
              options: [{ label: 'Chess', value: 'chess' }],
            },
          ],
        },
      ],
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.components).toEqual([
      {
        type: 1,
        components: [
          { type: 2, custom_id: 'cma:join', label: 'Join', style: 3 },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: 'cma:game',
            options: [{ label: 'Chess', value: 'chess' }],
          },
        ],
      },
    ]);
  });

  it('sends a V2 container with a nested select menu', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_send_message', {
      components_v2: true,
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: 'Pick someone' },
            { type: 1, components: [{ type: 5, custom_id: 'player' }] },
          ],
        },
      ],
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.flags).toBe(32_768);
    expect(body.components[0].components[1].components[0].custom_id).toBe(
      'cma:player',
    );
    expect(body.content).toBeUndefined();
  });

  it('registers a modal before sending its button', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    const saveModal = vi.fn().mockResolvedValue(undefined);
    await runDiscordTool(
      {
        guildId: guild,
        currentChannel: origin,
        triggeringMessage: trigger,
        botId: origin,
        saveModal,
      },
      'discord_send_message',
      {
        content: 'Tell us',
        components: [
          {
            type: 1,
            components: [
              { type: 2, style: 1, label: 'Open', custom_id: 'form' },
            ],
          },
        ],
        modals: [
          {
            button_id: 'form',
            title: 'Your answer',
            components: [
              {
                type: 18,
                label: 'Name',
                component: { type: 4, custom_id: 'name', style: 1 },
              },
            ],
          },
        ],
      },
    );
    expect(saveModal).toHaveBeenCalledOnce();
    const [id, modal] = saveModal.mock.calls[0]!;
    expect(modal).toMatchObject({
      title: 'Your answer',
      components: [{ type: 18 }],
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.components[0].components[0].custom_id).toBe(`cma:m:${id}`);
  });

  it('rejects invalid Discord components', async () => {
    await expect(
      run('discord_send_message', {
        content: 'Choose',
        components: [{ type: 1, components: [{ type: 999 }] }],
      }),
    ).rejects.toThrow('Invalid Discord components');
  });

  it('discovers channels and active threads in the configured server', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([metadata]))
      .mockResolvedValueOnce(
        Response.json({
          threads: [{ ...metadata, parent_id: origin }],
          members: [],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_list_channels', { query: 'help' }),
    ).resolves.toEqual([expect.objectContaining({ id: target, name: 'help' })]);
    await expect(run('discord_list_threads', {})).resolves.toEqual({
      threads: [expect.objectContaining({ id: target, parent_id: origin })],
      has_more: false,
    });
  });

  it('searches messages and preserves links to their channels', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        total_results: 1,
        messages: [[{ ...entry, channel_id: target }]],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_search_messages', { query: 'FAQ' }),
    ).resolves.toEqual(
      expect.objectContaining({
        total_results: 1,
        messages: [
          expect.objectContaining({ url: `${channelUrl}/${message}` }),
        ],
      }),
    );
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      `/guilds/${guild}/messages/search?`,
    );
  });

  it('reports an unindexed search instead of claiming there are no results', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json(
          {
            message: 'Index not yet available',
            code: 110_000,
            retry_after: 2,
          },
          { status: 202 },
        ),
      ),
    );
    await expect(
      run('discord_search_messages', { query: 'FAQ' }),
    ).rejects.toThrow('search is not ready');
  });

  it('reads the latest history for scheduled agent tasks', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(metadata))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', fetchMock);
    await runDiscordTool(
      {
        guildId: guild,
        currentChannel: target,
        triggeringMessage: trigger,
        scheduled: true,
      },
      'discord_recent_messages',
      {},
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).not.toContain('before=');
  });

  it('loads messages around a message and rejects conflicting cursors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(metadata))
      .mockResolvedValueOnce(Response.json([entry]));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_recent_messages', { channel: target, around: message });
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(`around=${message}`);
    await expect(
      run('discord_recent_messages', { before: message, after: trigger }),
    ).rejects.toThrow('only one');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not follow redirects with bot credentials', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.redirect('https://example.invalid/'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_send_message', { content: 'hello' }),
    ).rejects.toMatchObject({ status: 302 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('posts inline with user mentions enabled and a stable nonce', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_send_message', {
        content: `Hello <@${message}> @everyone`,
        reply_to: trigger,
      }),
    ).resolves.toEqual({ message_id: message });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${origin}/messages`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      content: `Hello <@${message}> @everyone`,
      message_reference: { message_id: trigger, fail_if_not_exists: true },
      allowed_mentions: { parse: ['users'], replied_user: false },
      nonce: expect.stringMatching(/^[a-f0-9]{24}$/),
      enforce_nonce: true,
    });
    await expect(
      run('discord_send_message', { content: 'Hi', channel: target }),
    ).rejects.toThrow('Unrecognized key');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('suppresses mention notifications for scheduled sends', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await runDiscordTool(
      {
        guildId: guild,
        currentChannel: origin,
        triggeringMessage: trigger,
        scheduled: true,
      },
      'discord_send_message',
      { content: `<@${message}>` },
    );
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)),
    ).toMatchObject({
      allowed_mentions: { parse: [], replied_user: false },
    });
  });

  it('sends an inline reply to the triggering thread', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await runDiscordTool(
      {
        guildId: guild,
        currentChannel: target,
        triggeringMessage: trigger,
        botId: origin,
        callId: 'thread-reply',
      },
      'discord_send_message',
      { content: 'Hello in the thread', reply_to: trigger },
    );
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${target}/messages`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(
      expect.objectContaining({
        message_reference: { message_id: trigger, fail_if_not_exists: true },
      }),
    );
  });

  it('uses the same nonce for repeated calls and different nonces for different calls', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_send_message', { content: 'Hi' }, 'first-call');
    await run('discord_send_message', { content: 'Hi' }, 'first-call');
    await run('discord_send_message', { content: 'Hi' }, 'second-call');
    const bodies = fetchMock.mock.calls.map(([, options]) =>
      JSON.parse(String(options?.body)),
    );
    expect(bodies[0].nonce).toBe('337036258efece6be1fd424a');
    expect(bodies[1].nonce).toBe(bodies[0].nonce);
    expect(bodies[2].nonce).toBe('5ad9d7c3c9fd6d0964c69bfe');
  });

  it.each([
    {
      name: 'discord_edit_message',
      input: { owned_message: message, content: 'Corrected' },
    },
    { name: 'discord_delete_message', input: { owned_message: message } },
  ])(
    'refuses $name on messages from another author',
    async ({ name, input }) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json({
          ...entry,
          author: { id: target },
          channel_id: origin,
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      await expect(run(name, input)).rejects.toThrow('own messages');
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it('removes the bot’s own reaction and no other user’s', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_remove_reaction', {
      emoji: '👍',
      target_message: message,
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${origin}/messages/${message}/reactions/%F0%9F%91%8D/@me`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('returns a rate-limit error without retrying a long Discord backoff', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { retry_after: 30 },
          { status: 429, headers: { 'retry-after': '30' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_send_message', { content: 'Hi' }),
    ).rejects.toBeInstanceOf(DiscordAPIError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'discord_get_message',
      args: { message: `${channelUrl}/${message}` },
      path: `/messages/${message}`,
      response: entry,
    },
    {
      name: 'discord_recent_messages',
      args: { channel: `<#${target}>`, limit: 2 },
      path: '/messages?limit=2',
      response: [entry],
    },
    {
      name: 'discord_list_pins',
      args: { channel: channelUrl },
      path: '/messages/pins?limit=10',
      response: { items: [{ message: entry }], has_more: false },
    },
  ])(
    'reads $name in another channel',
    async ({ name, args, path, response }) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(metadata))
        .mockResolvedValueOnce(Response.json(response));
      vi.stubGlobal('fetch', fetchMock);
      expect(JSON.stringify(await run(name, args))).toContain(
        `${channelUrl}/${message}`,
      );
      expect(fetchMock).toHaveBeenLastCalledWith(
        `https://discord.com/api/v10/channels/${target}${path}`,
        expect.objectContaining({ method: 'GET' }),
      );
    },
  );

  it('rejects a message link that conflicts with the requested channel', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_get_message', {
        channel: origin,
        message: `${channelUrl}/${message}`,
      }),
    ).rejects.toThrow('The message link does not match the requested channel');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns only the useful channel metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(metadata)),
    );
    await expect(
      run('discord_get_channel', { channel: target }),
    ).resolves.toEqual({
      id: target,
      name: 'help',
      topic: 'Read the pins',
    });
  });

  it('reads a restricted channel in another server and links to its actual server', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ...metadata,
          guild_id: origin,
          nsfw: true,
          permission_overwrites: [
            { id: origin, type: 0, allow: '0', deny: '1024' },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json([entry]));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_recent_messages', { channel: target }),
    ).resolves.toEqual([
      expect.objectContaining({
        url: `https://discord.com/channels/${origin}/${target}/${message}`,
      }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads message links from another server', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...metadata, guild_id: origin }))
      .mockResolvedValueOnce(Response.json(entry));
    vi.stubGlobal('fetch', fetchMock);
    const url = `https://discord.com/channels/${origin}/${target}/${message}`;
    await expect(run('discord_get_message', { message: url })).resolves.toEqual(
      expect.objectContaining({ url }),
    );
  });

  it('lets Discord reject access to a channel', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { message: 'Missing Access', code: 50_001 },
          { status: 403 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_recent_messages', { channel: target }),
    ).rejects.toBeInstanceOf(DiscordAPIError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['👍', '%F0%9F%91%8D'],
    [`<:wave:${message}>`, `wave%3A${message}`],
    [`<a:wave:${message}>`, `wave%3A${message}`],
    [`wave:${message}`, `wave%3A${message}`],
  ])('puts %s on the triggering message', async (emoji, encoded) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await run('discord_add_reaction', { emoji });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${origin}/messages/${trigger}/reactions/${encoded}/@me`,
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('rejects malformed emoji or a caller-supplied reaction target before fetching', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_add_reaction', { emoji: '👍🎉' }),
    ).rejects.toThrow('one Unicode emoji or a Discord custom emoji');
    await expect(
      run('discord_add_reaction', { emoji: '<a:wave:123>' }),
    ).rejects.toThrow('one Unicode emoji or a Discord custom emoji');
    await expect(
      run('discord_add_reaction', { emoji: '👍', channel: target, message }),
    ).rejects.toThrow('Unrecognized');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
