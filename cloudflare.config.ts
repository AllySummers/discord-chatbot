import { bindings, defineConfig, defineContainer, exports } from 'cf/config';

const worker = 'duckpond';
const domain = 'duckpond.ay.ms';
// Turns /site on. Needs the Workers for Platforms plan, so it is off by default.
const sites = process.env.SITES_NAMESPACE;
if (sites && !process.env.SITES_ACCOUNT_ID) {
  throw new Error('SITES_NAMESPACE also needs SITES_ACCOUNT_ID.');
}
const sandbox = defineContainer({
  name: 'duckpond-sandbox',
  schedulingPolicy: 'durable-object',
  images: { mise: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
  worker: {
    name: worker,
    entrypoint: './src/index.ts',
    domains: [domain],
    compatibilityDate: '2026-12-16',
    compatibilityFlags: [
      'nodejs_compat',
      'fetch_redirect_error',
      // Requests to our own domain must not skip its firewall and access rules.
      'global_fetch_strictly_public',
    ],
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
      SANDBOXES: bindings.durableObject({ worker, exportName: 'Sandbox' }),
      AI: bindings.ai(),
      LOADER: bindings.workerLoader(),
      DISCORD_BOT_TOKEN: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
      GITHUB_TOKEN: bindings.secret(),
      DISCORD_APPLICATION_ID: bindings.text(
        process.env.DISCORD_APPLICATION_ID ?? '',
      ),
      DISCORD_GUILD_IDS: bindings.text(process.env.DISCORD_GUILD_IDS ?? ''),
      DISCORD_OWNER_ID: bindings.text(process.env.DISCORD_OWNER_ID ?? ''),
      DISCORD_AMBIENT: bindings.text(process.env.DISCORD_AMBIENT || 'true'),
      ...(sites && {
        SITES: bindings.dispatchNamespace({ namespace: sites }),
        SITES_API_TOKEN: bindings.secret(),
        SITES_NAMESPACE: bindings.text(sites),
        SITES_ACCOUNT_ID: bindings.text(process.env.SITES_ACCOUNT_ID ?? ''),
        SITES_ORIGIN: bindings.text(`https://${domain}`),
      }),
    },
    exports: {
      DiscordGatewayDO: exports.durableObject({ storage: 'sqlite' }),
      Conversation: exports.durableObject({ storage: 'sqlite' }),
      Sandbox: exports.durableObject({ storage: 'sqlite', container: sandbox }),
      // Retired classes. Deploying this permanently deletes their stored data.
      ChannelScheduler: exports.durableObject({ state: 'deleted' }),
      IngressAgent: exports.durableObject({ state: 'deleted' }),
      ChatSdkStateAgent: exports.durableObject({ state: 'deleted' }),
    },
  },
  containers: [sandbox],
});
