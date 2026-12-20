import { describe, expect, it } from 'vitest';
import { isAllowedMessage } from '../src/policy';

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
});
