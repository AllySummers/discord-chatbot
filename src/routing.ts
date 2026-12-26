import { getAgentByName } from 'agents';
import type { Env } from './env';

export const conversationFor = (
  env: Env,
  {
    guildId,
    channelId,
  }: {
    guildId: string;
    channelId: string;
  },
) => getAgentByName(env.CONVERSATIONS, `${guildId}:${channelId}`);
