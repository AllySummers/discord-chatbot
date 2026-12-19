import { describe, expect, it } from 'vitest';
import { isAllowedMessage } from '../src/policy';

const message = {
  id: 'm',
  guild_id: 'g',
  channel_id: 'c',
  author: { id: 'u' },
};
describe('Discord ingress policy', () => {
  it('only accepts human messages in explicitly allowed guild channels', () => {
    expect(isAllowedMessage(message, 'g', ['c'])).toBe(true);
    expect(isAllowedMessage(message, 'g', [])).toBe(false);
    expect(
      isAllowedMessage({ ...message, guild_id: 'other' }, 'g', ['c']),
    ).toBe(false);
    expect(
      isAllowedMessage({ ...message, guild_id: undefined }, 'g', ['c']),
    ).toBe(false);
    expect(
      isAllowedMessage({ ...message, channel_id: 'other' }, 'g', ['c']),
    ).toBe(false);
    expect(
      isAllowedMessage({ ...message, author: { id: 'u', bot: true } }, 'g', [
        'c',
      ]),
    ).toBe(false);
    expect(isAllowedMessage({ ...message, webhook_id: 'w' }, 'g', ['c'])).toBe(
      false,
    );
  });
});
