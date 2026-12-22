import type { Conversation } from './conversation';
import type { DiscordkitGateway } from './discordkit-gateway';
import type { IngressAgent } from './index';
import type { ChannelScheduler } from './scheduling';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordkitGateway>;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  SCHEDULES: DurableObjectNamespace<ChannelScheduler>;
  SESSION_ROUTES: DurableObjectNamespace<IngressAgent>;
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_WEBHOOK_SIGNING_KEY?: string;
  CMA_AGENT_ID: string;
  CMA_ENVIRONMENT_ID: string;
  CMA_MEMORY_STORE_ID: string;
  DISCORD_BOT_TOKEN: string;
  IGDB_CLIENT_ID?: string;
  IGDB_CLIENT_SECRET?: string;
  GATEWAY_ADMIN_SECRET: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_GUILD_ID: string;
  DISCORD_AMBIENT_CHANNEL_IDS?: string;
  CMA_AGENT_REVISION?: string;
  PUBLIC_BASE_URL: string;
}
