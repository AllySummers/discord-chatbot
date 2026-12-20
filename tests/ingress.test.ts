import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { IngressAgent } from '../src/ingress';

const guild = '100000000000000001';
const channel = '100000000000000002';
const bot = '100000000000000003';
const user = '100000000000000004';
const reply = '100000000000000005';
const id = '100000000000000006';
const data = {
  id,
  guild_id: guild,
  channel_id: channel,
  type: 0,
  author: { id: user, username: 'Username' },
  member: { nick: 'Nickname' },
  content: 'Hello',
  timestamp: '2026-12-20T04:00:00Z',
};
const event = (payload: object) => ({
  type: 'GATEWAY_MESSAGE_CREATE',
  data: payload,
});
const setup = (type = 0, status = 200) => {
  const accept = vi
    .fn<(message: unknown) => Promise<void>>()
    .mockResolvedValue(undefined);
  const getByName = vi.fn<(name: string) => { accept: typeof accept }>(() => ({
    accept,
  }));
  const env = {
    DISCORD_BOT_TOKEN: 'bot-token',
    DISCORD_APPLICATION_ID: bot,
    DISCORD_GUILD_ID: guild,
    DISCORD_CHANNEL_IDS: channel,
    CONVERSATIONS: { getByName },
  } as unknown as Env;
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ id: channel, guild_id: guild, type }, { status }),
    );
  vi.stubGlobal('fetch', fetchMock);
  return {
    ingress: new IngressAgent({} as DurableObjectState, env),
    accept,
    getByName,
    fetchMock,
  };
};

describe('native gateway ingress', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('routes a direct mention with Discord context into the channel’s conversation', async () => {
    const { ingress, getByName, accept } = setup();
    await expect(
      ingress.receive(event({ ...data, mentions: [{ id: bot }] })),
    ).resolves.toBe(204);
    expect(getByName).toHaveBeenCalledExactlyOnceWith(`${guild}:${channel}`);
    expect(accept).toHaveBeenCalledExactlyOnceWith({
      id,
      guildId: guild,
      channelId: channel,
      author: { id: user, name: 'Nickname' },
      text: 'Hello',
      timestamp: data.timestamp,
      explicit: true,
      mentions: [bot],
      reply: null,
    });
  });

  it('recognizes pingless replies to the bot and does not treat a reply to another user as direct', async () => {
    const { ingress, accept } = setup();
    const payload = {
      ...data,
      type: 19,
      mentions: [],
      message_reference: { message_id: reply, channel_id: channel, type: 0 },
      referenced_message: {
        id: reply,
        channel_id: channel,
        author: { id: bot },
        content: 'Bot reply',
      },
    };
    await ingress.receive(event(payload));
    await ingress.receive(
      event({
        ...payload,
        referenced_message: {
          ...payload.referenced_message,
          author: { id: user },
        },
      }),
    );
    expect(accept).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        explicit: true,
        reply: { id: reply, authorId: bot, text: 'Bot reply' },
      }),
    );
    expect(accept).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ explicit: false }),
    );
  });

  it.each([
    { author: { id: bot } },
    { author: { id: user, bot: true } },
    { webhook_id: reply },
    { guild_id: reply },
    { channel_id: reply },
  ])(
    'rejects filtered events before REST or conversation routing',
    async (override) => {
      const { ingress, accept, fetchMock } = setup();
      await expect(
        ingress.receive(event({ ...data, ...override })),
      ).resolves.toBe(204);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(accept).not.toHaveBeenCalled();
    },
  );

  it('rejects authoritative thread metadata before dispatch', async () => {
    const { ingress, accept } = setup(11);
    await expect(ingress.receive(event(data))).resolves.toBe(204);
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects Discord permission errors without exposing Discord response details to CMA', async () => {
    const { ingress } = setup(0, 403);
    await expect(
      ingress.runDiscordTool({
        channelId: channel,
        messageId: id,
        name: 'discord_get_channel',
        input: {},
        callId: 'call',
      }),
    ).resolves.toEqual({
      isError: true,
      content: 'Discord denied the bot access to this resource (HTTP 403).',
    });
  });

  it('blocks REST redirects', async () => {
    const { ingress, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(
      Response.redirect('https://example.invalid/'),
    );
    await expect(
      ingress.runDiscordTool({
        channelId: channel,
        messageId: id,
        name: 'discord_get_channel',
        input: {},
        callId: 'call',
      }),
    ).resolves.toEqual({
      isError: true,
      content: 'Discord rejected the request (HTTP 302).',
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });
});
