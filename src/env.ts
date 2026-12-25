import type { Conversation } from './conversation';
import type { DiscordkitGateway } from './discordkit-gateway';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordkitGateway>;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  AI: Ai;
  LOADER: WorkerLoader;
  DISCORD_BOT_TOKEN: string;
  GATEWAY_ADMIN_SECRET: string;
  /** Belongs to the bot's own GitHub account, never to a person's. */
  GITHUB_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_GUILD_ID: string;
  DISCORD_CHANNEL_IDS: string;
  DISCORD_SHARED_CHANNEL_IDS?: string;
  DISCORD_AMBIENT_CHANNEL_IDS?: string;
  DISCORD_OWNER_ID?: string;
}
