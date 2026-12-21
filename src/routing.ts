import { getAgentByName } from 'agents';
import type { Env } from './env';
import { allowedChannel } from './policy';

export const conversationFor = (
  env: Env,
  {
    guildId,
    channelId,
  }: {
    guildId: string;
    channelId: string;
  },
) => {
  if (!allowedChannel(env, guildId, channelId)) {
    throw new Error('Channel outside configured scope.');
  }
  return getAgentByName(env.CONVERSATIONS, `${guildId}:${channelId}`);
};
