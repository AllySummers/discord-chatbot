import type { Conversation } from './conversation';
import type { DiscordGatewayDO } from './gateway/durable-object';
import type { IngressAgent } from './ingress';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordGatewayDO>;
  INGRESS: DurableObjectNamespace<IngressAgent>;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_WEBHOOK_SIGNING_KEY?: string;
  CMA_AGENT_ID: string;
  CMA_ENVIRONMENT_ID: string;
  CMA_MEMORY_STORE_ID: string;
  DISCORD_BOT_TOKEN: string;
  GATEWAY_BRIDGE_SECRET: string;
  GATEWAY_ADMIN_SECRET: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_GUILD_ID: string;
  DISCORD_CHANNEL_IDS: string;
  DISCORD_AMBIENT_CHANNEL_IDS?: string;
  ANTHROPIC_CLASSIFIER_MODEL?: string;
  CMA_AGENT_REVISION?: string;
  PUBLIC_BASE_URL: string;
}
