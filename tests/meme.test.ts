/* oxlint-disable vitest/no-conditional-in-test -- route mocked HTTP requests */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discord } from '@discordkit/client';
import { runDiscordTool } from '../src/discord-tools';
import { configureDiscord } from '../src/discordkit-rest';

const context = () => {
  configureDiscord('test');
  return {
    guildId: '100000000000000001',
    currentChannel: '100000000000000002',
    triggeringMessage: '100000000000000003',
    readableChannels: ['100000000000000002'],
    allowedChannels: ['100000000000000002'],
    ensureActive: vi.fn<() => void>(),
    callId: 'test-call',
    botId: '100000000000000004',
    userId: '100000000000000005',
    scheduled: false,
    saveModal: vi.fn<() => Promise<void>>(),
    schedules: {
      create: vi.fn<() => Promise<unknown>>(),
      list: vi.fn<() => Promise<unknown>>(),
      cancel: vi.fn<() => Promise<boolean>>(),
    },
  };
};

describe('meme image uploads', () => {
  afterEach(() => {
    discord.clearSession();
    vi.unstubAllGlobals();
  });

  it('uses a filename matching the downloaded image type', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url === 'https://api.memegen.link/images') {
          return Response.json({ url: 'https://api.memegen.link/image.jpg' });
        }
        if (url === 'https://api.memegen.link/image.jpg') {
          return new Response(new Uint8Array([1, 2, 3]), {
            headers: { 'content-type': 'image/jpeg' },
          });
        }
        return Response.json({ id: '100000000000000004' });
      });
    vi.stubGlobal('fetch', fetchMock);
    await runDiscordTool(context(), 'meme_generate', {
      template_id: 'test',
      text: ['hello'],
      extension: 'jpg',
    });
    const request = fetchMock.mock.calls[2]?.[1];
    const form = request?.body as FormData;
    expect((form.get('files[0]') as File).name).toBe('meme.jpg');
  });

  it('sends replies with stable nonces and suppresses scheduled mentions', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ id: '100000000000000004' }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const reply = { content: 'hello', reply_to: '100000000000000003' };
    await runDiscordTool(context(), 'discord_send_message', reply);
    await runDiscordTool(
      { ...context(), scheduled: true },
      'discord_send_message',
      reply,
    );
    const first = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    const second = JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string);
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
      runDiscordTool(context(), 'meme_generate', {
        template_id: 'test',
        text: ['hello'],
      }),
    ).rejects.toThrow('too large');
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
