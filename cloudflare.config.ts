import { bindings, defineConfig, defineContainer, exports } from 'cf/config';

const worker = 'duckpond';
const domain = 'duckpond.ay.ms';

/** Bindings for /site. It stays off until its backend's settings are filled in. */
const siteBindings = () => {
  const {
    SITES_BACKEND: backend = '',
    SITES_KV_ID: id,
    SITES_EXPIRY_DAYS: days = '',
    SITES_NAMESPACE: namespace,
    SITES_ACCOUNT_ID: account,
  } = process.env;
  const origin = bindings.text(`https://${domain}`);
  switch (backend || 'kv') {
    case 'kv':
      if (!id) {
        return {};
      }
      if (days && !/^[1-9]\d{0,2}$/.test(days)) {
        throw new Error('SITES_EXPIRY_DAYS must be from 1 to 999.');
      }
      return {
        SITES_BACKEND: bindings.text('kv'),
        SITES_ORIGIN: origin,
        SITES_KV: bindings.kv({ id }),
        SITES_EXPIRY_DAYS: bindings.text(days || '30'),
      };
    case 'platform':
      if (!namespace || !account) {
        throw new Error(
          'SITES_BACKEND=platform needs SITES_NAMESPACE and SITES_ACCOUNT_ID.',
        );
      }
      return {
        SITES_BACKEND: bindings.text('platform'),
        SITES_ORIGIN: origin,
        SITES: bindings.dispatchNamespace({ namespace }),
        SITES_API_TOKEN: bindings.secret(),
        SITES_NAMESPACE: bindings.text(namespace),
        SITES_ACCOUNT_ID: bindings.text(account),
      };
    default:
      throw new Error('SITES_BACKEND must be kv or platform.');
  }
};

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
      ...siteBindings(),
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
