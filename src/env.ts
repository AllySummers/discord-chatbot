import type { Conversation } from './conversation';
import type { DiscordkitGateway } from './discordkit-gateway';
import type * as main from './index';
import type { Sandbox } from './sandbox';

declare global {
  namespace Cloudflare {
    // Types ctx.exports.
    interface GlobalProps {
      mainModule: typeof main;
    }
  }
}

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordkitGateway>;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  SANDBOXES: DurableObjectNamespace<Sandbox>;
  AI: Ai;
  LOADER: WorkerLoader;
  DISCORD_BOT_TOKEN: string;
  GATEWAY_ADMIN_SECRET: string;
  /** Belongs to the bot's own GitHub account, never to a person's. */
  GITHUB_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  /** Comma-separated. */
  DISCORD_GUILD_IDS: string;
  DISCORD_OWNER_ID?: string;
  /** Only `true` lets the bot join in without being addressed. */
  DISCORD_AMBIENT: string;
  /** Generated sites. All five are set together, or none when it is off. */
  SITES?: DispatchNamespace;
  /** Can only edit Workers in `SITES_NAMESPACE`. Never passed to a site. */
  SITES_API_TOKEN?: string;
  SITES_NAMESPACE?: string;
  SITES_ACCOUNT_ID?: string;
  SITES_ORIGIN?: string;
}
