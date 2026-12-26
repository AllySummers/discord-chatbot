import { describe, expect, it } from 'vitest';
import {
  memoryCommand,
  parseGatewayMessage,
  parseGatewayInteraction,
  parseModalSubmission,
  parseModelCommand,
} from '../src/policy';

const guild = '100000000000000001';
const bot = '100000000000000002';
const channel = '100000000000000004';
const user = '100000000000000005';
const secondGuild = '100000000000000007';
const env = {
  DISCORD_GUILD_IDS: `${guild}, ${secondGuild}`,
  DISCORD_APPLICATION_ID: bot,
};
const human = {
  id: '100000000000000003',
  guild_id: guild,
  channel_id: channel,
  type: 0,
  content: 'hello',
  author: { id: user },
};
const parseMessage = (data: unknown) =>
  parseGatewayMessage({ type: 'GATEWAY_MESSAGE_CREATE', data }, env);

describe('Discord ingress policy', () => {
  it('accepts human messages and rejects bots, webhooks and foreign guilds', () => {
    expect(parseMessage(human)).toBeDefined();
    expect(parseMessage({ ...human, guild_id: secondGuild })?.guildId).toBe(
      secondGuild,
    );
    for (const change of [
      { guild_id: '100000000000000006' },
      { author: { id: user, bot: true } },
      { webhook_id: '1' },
    ]) {
      expect(parseMessage({ ...human, ...change })).toBeUndefined();
    }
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

  it('rejects interactions from the wrong place or user', () => {
    const common = {
      id: '100000000000000003',
      token: 'token',
      application_id: bot,
      guild_id: guild,
      channel_id: channel,
      member: { user: { id: user } },
    };
    const click = {
      ...common,
      type: 3,
      message: { id: '100000000000000006', author: { id: bot } },
      data: { custom_id: 'bot:vote', component_type: 2 },
    };
    const modal = {
      ...common,
      type: 5,
      data: {
        custom_id: 'bot:s:00000000-0000-0000-0000-000000000000',
        components: [],
      },
    };
    const command = { ...common, type: 2, data: { name: 'model' } };
    const parsers = [
      [parseGatewayInteraction, click],
      [parseModalSubmission, modal],
      [parseModelCommand, command],
    ] as const;
    const wrong = [
      { guild_id: '100000000000000009' },
      { application_id: '100000000000000009' },
      { channel_id: 'general' },
      { member: { user: { id: user, bot: true } } },
      { member: { user: { id: user, system: true } } },
      { member: { user: { id: bot } } },
    ];
    for (const [parse, data] of parsers) {
      const type = 'GATEWAY_INTERACTION_CREATE';
      expect(parse({ type, data }, env)).toBeDefined();
      for (const change of wrong) {
        expect(
          parse({ type, data: { ...data, ...change } }, env),
        ).toBeUndefined();
      }
    }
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

  const file = (id: string) => ({
    id,
    filename: 'photo.png',
    size: 3,
    content_type: 'image/png',
    url: `https://cdn.discordapp.com/attachments/1/${id}/photo.png`,
  });

  it('retains image-only message attachments', () => {
    const attachment = file('100000000000000007');
    const parsed = parseMessage({
      ...human,
      content: '',
      attachments: [attachment],
    });
    expect(parsed?.attachments).toEqual([attachment]);
  });

  it('includes the files of a message the bot is asked about in a reply', () => {
    const quoted = file('100000000000000007');
    const reply = {
      ...human,
      type: 19,
      mentions: [{ id: bot }],
      message_reference: { message_id: '100000000000000006' },
      referenced_message: {
        id: '100000000000000006',
        channel_id: channel,
        author: { id: user },
        attachments: [quoted],
      },
    };
    expect(parseMessage(reply)?.attachments).toEqual([
      { ...quoted, from_reply: true },
    ]);
    // Replying to someone else without addressing the bot is not a request.
    expect(
      parseMessage({ ...reply, mentions: [] })?.attachments,
    ).toBeUndefined();
  });

  it('keeps modal upload URLs out of the interaction text', () => {
    const { id, ...upload } = file('100000000000000007');
    const parsed = parseModalSubmission(
      {
        type: 'GATEWAY_INTERACTION_CREATE',
        data: {
          id: '100000000000000003',
          token: 'token',
          application_id: bot,
          guild_id: guild,
          channel_id: channel,
          member: { user: { id: user } },
          type: 5,
          data: {
            custom_id: 'bot:s:00000000-0000-0000-0000-000000000000',
            components: [{ values: [id] }],
            resolved: { attachments: { [id]: upload } },
          },
        },
      },
      env,
    );
    expect(parsed?.message.attachments).toEqual([{ id, ...upload }]);
    expect(JSON.stringify(parsed?.message.interaction)).not.toContain(
      upload.url,
    );
  });
});
