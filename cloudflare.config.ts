import { bindings, defineConfig, exports } from 'cf/config';

const worker = 'duckpond';
export default defineConfig({
  worker: {
    name: worker,
    entrypoint: './src/index.ts',
    domains: ['duckpond.ay.ms'],
    compatibilityDate: '2026-12-16',
    compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error'],
    observability: {
      enabled: true,
      issues: { enabled: true },
      logs: { enabled: true, headSamplingRate: 1, persist: true },
      traces: { enabled: true },
    },
    env: {
      DISCORD_GATEWAY: bindings.durableObject({
        worker,
        exportName: 'DiscordGatewayDO',
      }),
      CONVERSATIONS: bindings.durableObject({
        worker,
        exportName: 'Conversation',
      }),
      AI: bindings.ai(),
      LOADER: bindings.workerLoader(),
      DISCORD_BOT_TOKEN: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
      GITHUB_TOKEN: bindings.secret(),
      DISCORD_APPLICATION_ID: bindings.text(
        process.env.DISCORD_APPLICATION_ID ?? '',
      ),
      DISCORD_GUILD_ID: bindings.text(process.env.DISCORD_GUILD_ID ?? ''),
      DISCORD_CHANNEL_IDS: bindings.text(process.env.DISCORD_CHANNEL_IDS ?? ''),
      DISCORD_SHARED_CHANNEL_IDS: bindings.text(
        process.env.DISCORD_SHARED_CHANNEL_IDS ?? '',
      ),
      DISCORD_AMBIENT_CHANNEL_IDS: bindings.text(
        process.env.DISCORD_AMBIENT_CHANNEL_IDS ?? '',
      ),
      DISCORD_OWNER_ID: bindings.text(process.env.DISCORD_OWNER_ID ?? ''),
    },
    exports: {
      DiscordGatewayDO: exports.durableObject({ storage: 'sqlite' }),
      Conversation: exports.durableObject({ storage: 'sqlite' }),
      // Retired classes. Deploying this permanently deletes their stored data.
      ChannelScheduler: exports.durableObject({ state: 'deleted' }),
      IngressAgent: exports.durableObject({ state: 'deleted' }),
      ChatSdkStateAgent: exports.durableObject({ state: 'deleted' }),
    },
  },
});
