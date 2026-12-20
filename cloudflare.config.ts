import { bindings, defineConfig, exports } from 'cf/config';

const workerName = process.env.POC_WORKER_NAME ?? 'discord-cma-poc';
const publicOrigin = process.env.PUBLIC_BASE_URL;
const hostname = publicOrigin ? new URL(publicOrigin).hostname : '';

export default defineConfig({
  worker: {
    name: workerName,
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-17',
    compatibilityFlags: ['nodejs_compat'],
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
      ANTHROPIC_API_KEY: bindings.secret(),
      ANTHROPIC_WEBHOOK_SIGNING_KEY: bindings.secret(),
      CMA_AGENT_ID: bindings.text(process.env.CMA_AGENT_ID ?? ''),
      CMA_ENVIRONMENT_ID: bindings.text(process.env.CMA_ENVIRONMENT_ID ?? ''),
      CMA_MEMORY_STORE_ID: bindings.text(process.env.CMA_MEMORY_STORE_ID ?? ''),
      INGRESS: bindings.durableObject({
        worker: workerName,
        exportName: 'IngressAgent',
      }),
      DISCORD_BOT_TOKEN: bindings.secret(),
      GATEWAY_BRIDGE_SECRET: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
      DISCORD_APPLICATION_ID: bindings.text(
        process.env.DISCORD_APPLICATION_ID ?? '',
      ),
      DISCORD_GUILD_ID: bindings.text(process.env.DISCORD_GUILD_ID ?? ''),
      DISCORD_CHANNEL_IDS: bindings.text(process.env.DISCORD_CHANNEL_IDS ?? ''),
      DISCORD_AMBIENT_CHANNEL_IDS: bindings.text(
        process.env.DISCORD_AMBIENT_CHANNEL_IDS ?? '',
      ),
      ANTHROPIC_CLASSIFIER_MODEL: bindings.text(
        process.env.ANTHROPIC_CLASSIFIER_MODEL ?? '',
      ),
      CMA_AGENT_REVISION: bindings.text(process.env.CMA_AGENT_REVISION ?? ''),
      PUBLIC_BASE_URL: bindings.text(process.env.PUBLIC_BASE_URL ?? ''),
    },
    exports: {
      Conversation: exports.durableObject({ storage: 'sqlite' }),
      IngressAgent: exports.durableObject({ storage: 'sqlite' }),
      // Preserve the existing namespace during an in-place deploy.
      ChatSdkStateAgent: exports.durableObject({ storage: 'sqlite' }),
      DiscordGatewayDO: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
