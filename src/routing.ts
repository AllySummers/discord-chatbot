import { getAgentByName } from 'agents';
import type { Env } from './env';
import { inServer } from './policy';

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
  if (!inServer(env, guildId, channelId)) {
    throw new Error('Channel outside the configured servers.');
  }
  return getAgentByName(env.CONVERSATIONS, `${guildId}:${channelId}`);
};
