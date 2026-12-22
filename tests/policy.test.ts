import { describe, expect, it } from 'vitest';
import {
  memoryCommand,
  parseGatewayMessage,
  parseGatewayInteraction,
  parseModalSubmission,
} from '../src/policy';

const guild = '100000000000000001';
const bot = '100000000000000002';
const channel = '100000000000000004';
const user = '100000000000000005';
const env = { DISCORD_GUILD_ID: guild, DISCORD_APPLICATION_ID: bot };

describe('Discord ingress policy', () => {
  it('accepts human messages and rejects bots, webhooks and foreign guilds', () => {
    const data = {
      id: '100000000000000003',
      guild_id: guild,
      channel_id: channel,
      type: 0,
      content: 'hello',
      author: { id: user },
    };
    const parse = (value: unknown) =>
      parseGatewayMessage({ type: 'GATEWAY_MESSAGE_CREATE', data: value }, env);
    expect(parse(data)).toBeDefined();
    expect(parse({ ...data, guild_id: '100000000000000006' })).toBeUndefined();
    expect(parse({ ...data, author: { id: user, bot: true } })).toBeUndefined();
    expect(parse({ ...data, webhook_id: '1' })).toBeUndefined();
  });

  it('keeps component and modal inputs structured', () => {
    const common = {
      id: '100000000000000003',
      token: 'token',
      application_id: bot,
      guild_id: guild,
      channel_id: channel,
      member: { user: { id: user } },
    };
    const click = parseGatewayInteraction(
      {
        type: 'GATEWAY_INTERACTION_CREATE',
        data: {
          ...common,
          type: 3,
          message: {
            id: '100000000000000006',
            author: { id: bot },
            content: 'vote',
          },
          data: { custom_id: 'bot:vote', component_type: 3, values: ['yes'] },
        },
      },
      env,
    );
    expect(click?.message.interaction).toEqual({
      component: 'vote',
      values: ['yes'],
      source_message_id: '100000000000000006',
      source_message: 'vote',
    });
    const modal = parseModalSubmission(
      {
        type: 'GATEWAY_INTERACTION_CREATE',
        data: {
          ...common,
          type: 5,
          data: {
            custom_id: 'bot:s:00000000-0000-0000-0000-000000000000',
            components: [{ value: 'yes' }],
          },
        },
      },
      env,
    );
    expect(modal?.message.interaction?.modal_submission).toEqual([
      { value: 'yes' },
    ]);
  });

  it('accepts memory commands only after a leading mention or in a reply to the bot', () => {
    const message = (text: string, replyAuthor: string | null = null) => ({
      id: '100000000000000003',
      guildId: guild,
      channelId: channel,
      author: { id: user, name: 'user' },
      text,
      timestamp: '',
      mentions: [bot],
      reply: {
        id: '100000000000000006',
        authorId: replyAuthor,
        text: '',
      },
      explicit: true,
    });
    expect(memoryCommand(message(`<@${bot}> remember the picnic`), bot)).toBe(
      true,
    );
    expect(memoryCommand(message('forget the picnic', bot), bot)).toBe(true);
    expect(memoryCommand(message(`remember the picnic <@${bot}>`), bot)).toBe(
      false,
    );
    expect(
      memoryCommand(message(`remember the picnic <@${bot}>`, user), bot),
    ).toBe(false);
  });

  it('retains image-only message attachments', () => {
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
    expect(parsed?.attachments).toEqual([
      {
        id: attachment.id,
        filename: attachment.filename,
        size: attachment.size,
        content_type: attachment.content_type,
        unavailable: true,
      },
    ]);
  });
});
