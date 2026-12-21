import type { Conversation } from './conversation';
import type { DiscordkitGateway } from './discordkit-gateway';
import type { ChannelScheduler } from './scheduling';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordkitGateway>;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  SCHEDULES: DurableObjectNamespace<ChannelScheduler>;
  AI: Ai;
  LOADER: WorkerLoader;
  MODEL_ID: string;
  OPENAI_BASE_URL: string;
  MODEL_API_KEY?: string;
  DISCORD_BOT_TOKEN: string;
  GATEWAY_ADMIN_SECRET: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_GUILD_ID: string;
  DISCORD_CHANNEL_IDS: string;
  DISCORD_SHARED_CHANNEL_IDS?: string;
  DISCORD_AMBIENT_CHANNEL_IDS?: string;
  DISCORD_OWNER_ID?: string;
}
