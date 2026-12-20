import { describe, expect, it } from 'vitest';
import { isAllowedMessage, parseGatewayMessage } from '../src/policy';

const message = {
  id: 'm',
  guild_id: 'g',
  channel_id: 'c',
  author: { id: 'u' },
};
describe('Discord ingress policy', () => {
  it('accepts human messages from any channel in the configured guild', () => {
    expect(isAllowedMessage(message, 'g')).toBe(true);
    expect(isAllowedMessage({ ...message, channel_id: 'other' }, 'g')).toBe(
      true,
    );
    expect(isAllowedMessage({ ...message, guild_id: 'other' }, 'g')).toBe(
      false,
    );
    expect(isAllowedMessage({ ...message, guild_id: undefined }, 'g')).toBe(
      false,
    );
    expect(
      isAllowedMessage({ ...message, author: { id: 'u', bot: true } }, 'g'),
    ).toBe(false);
    expect(isAllowedMessage({ ...message, webhook_id: 'w' }, 'g')).toBe(false);
  });

  it('retains image-only message attachments', () => {
    const guild = '100000000000000001';
    const bot = '100000000000000002';
    const attachment = {
      id: '1',
      filename: 'photo.png',
      size: 3,
      content_type: 'image/png',
      url: 'https://cdn.discordapp.com/attachments/1/2/photo.png',
    };
    const parsed = parseGatewayMessage(
      {
        type: 'GATEWAY_MESSAGE_CREATE',
        data: {
          id: '100000000000000003',
          guild_id: guild,
          channel_id: '100000000000000004',
          type: 0,
          author: { id: '100000000000000005' },
          content: '',
          attachments: [attachment],
        },
      },
      { DISCORD_GUILD_ID: guild, DISCORD_APPLICATION_ID: bot },
    );
    expect(parsed?.attachments).toEqual([attachment]);
  });
});
