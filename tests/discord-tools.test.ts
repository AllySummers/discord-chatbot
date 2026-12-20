import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimitError } from '@discordjs/rest';
import { createDiscordRest } from '../src/discord-rest';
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
const roles = [{ id: guild, permissions: '66560' }];
const entry = {
  id: message,
  author: { username: 'helper' },
  content: 'See the FAQ',
  timestamp: '2026-01-01T00:00:00Z',
};
const run = (name: string, args: object) =>
  runDiscordTool(
    createDiscordRest('token'),
    {
      guildId: guild,
      currentChannel: origin,
      triggeringMessage: trigger,
      botId: origin,
      callId: 'test-call',
    },
    name,
    args,
  );

describe('Discord tools', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('forwards JSON request bodies to Discord', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await createDiscordRest('token').post(`/channels/${origin}/messages`, {
      body: { content: 'Hello', allowed_mentions: { parse: [] } },
    });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      content: 'Hello',
      allowed_mentions: { parse: [] },
    });
  });

  it('posts inline with mention notifications disabled and a stable nonce', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: message }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_send_message', {
        content: 'Hello @everyone',
        reply_to: trigger,
      }),
    ).resolves.toEqual({ message_id: message });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://discord.com/api/v10/channels/${origin}/messages`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      content: 'Hello @everyone',
      message_reference: { message_id: trigger, fail_if_not_exists: true },
      allowed_mentions: { parse: [], replied_user: false },
      nonce: expect.stringMatching(/^[a-f0-9]{24}$/),
      enforce_nonce: true,
    });
    await expect(
      run('discord_send_message', { content: 'Hi', channel: target }),
    ).rejects.toThrow('Unrecognized key');
    expect(fetchMock).toHaveBeenCalledOnce();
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
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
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
    ).rejects.toBeInstanceOf(RateLimitError);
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
    'reads $name in another public channel',
    async ({ name, args, path, response }) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(metadata))
        .mockResolvedValueOnce(Response.json(roles))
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

  it('returns only the useful public channel metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(metadata))
        .mockResolvedValueOnce(Response.json(roles)),
    );
    await expect(
      run('discord_get_channel', { channel: target }),
    ).resolves.toEqual({
      id: target,
      name: 'help',
      topic: 'Read the pins',
      url: channelUrl,
    });
  });

  it('rejects a returned channel from another guild before requesting its history', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...metadata, guild_id: target }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_recent_messages', { channel: target }),
    ).rejects.toThrow('in this server');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not read channels with restricted everyone or member access', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ...metadata,
          permission_overwrites: [
            { id: '100000000000000006', type: 0, allow: '0', deny: '1024' },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json(roles));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      run('discord_recent_messages', { channel: target }),
    ).rejects.toThrow('not readable by everyone');
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
