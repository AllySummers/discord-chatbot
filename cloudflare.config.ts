import { bindings, defineConfig, exports } from 'cf/config';

const workerName = 'duckpond';
const publicOrigin = 'https://duckpond.ay.ms';
const { hostname } = new URL(publicOrigin);

export default defineConfig({
  worker: {
    name: workerName,
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-20',
    compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error'],
    domains: hostname && !hostname.endsWith('.workers.dev') ? [hostname] : [],
    observability: {
      enabled: true,
      headSamplingRate: 1,
      issues: { enabled: true },
      logs: {
        enabled: true,
        headSamplingRate: 1,
        persist: true,
      },
      traces: { enabled: true, headSamplingRate: 1 },
    },
    env: {
      DISCORD_GATEWAY: bindings.durableObject({
        worker: workerName,
        exportName: 'DiscordGatewayDO',
      }),
      CONVERSATIONS: bindings.durableObject({
        worker: workerName,
        exportName: 'Conversation',
      }),
      SCHEDULES: bindings.durableObject({
        worker: workerName,
        exportName: 'ChannelScheduler',
      }),
      SESSION_ROUTES: bindings.durableObject({
        worker: workerName,
        exportName: 'IngressAgent',
      }),
      ANTHROPIC_API_KEY: bindings.secret(),
      ANTHROPIC_WEBHOOK_SIGNING_KEY: bindings.secret(),
      CMA_AGENT_ID: bindings.text(process.env.CMA_AGENT_ID ?? ''),
      CMA_ENVIRONMENT_ID: bindings.text(process.env.CMA_ENVIRONMENT_ID ?? ''),
      CMA_MEMORY_STORE_ID: bindings.text(process.env.CMA_MEMORY_STORE_ID ?? ''),
      DISCORD_BOT_TOKEN: bindings.secret(),
      IGDB_CLIENT_ID: bindings.secret(),
      IGDB_CLIENT_SECRET: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
      DISCORD_APPLICATION_ID: bindings.text(
        process.env.DISCORD_APPLICATION_ID ?? '',
      ),
      DISCORD_GUILD_ID: bindings.text(process.env.DISCORD_GUILD_ID ?? ''),
      DISCORD_AMBIENT_CHANNEL_IDS: bindings.text(
        process.env.DISCORD_AMBIENT_CHANNEL_IDS ?? '',
      ),
      CMA_AGENT_REVISION: bindings.text(process.env.CMA_AGENT_REVISION ?? ''),
      PUBLIC_BASE_URL: bindings.text(publicOrigin),
    },
    exports: {
      Conversation: exports.durableObject({ storage: 'sqlite' }),
      ChannelScheduler: exports.durableObject({ storage: 'sqlite' }),
      IngressAgent: exports.durableObject({ storage: 'sqlite' }),
      // Preserve the existing namespace during an in-place deploy.
      ChatSdkStateAgent: exports.durableObject({ storage: 'sqlite' }),
      DiscordGatewayDO: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
