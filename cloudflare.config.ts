import { bindings, defineConfig, exports } from 'cf/config';

const worker = 'discord-think-poc';
const endpoint = process.env.OPENAI_BASE_URL ?? '';
if (endpoint) {
  const url = URL.parse(endpoint);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'OPENAI_BASE_URL must be an HTTPS API root without credentials, query or fragment.',
    );
  }
}

export default defineConfig({
  worker: {
    name: worker,
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-16',
    compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error'],
    observability: { enabled: false },
    env: {
      DISCORD_GATEWAY: bindings.durableObject({
        worker,
        exportName: 'DiscordGatewayDO',
      }),
      CONVERSATIONS: bindings.durableObject({
        worker,
        exportName: 'Conversation',
      }),
      SCHEDULES: bindings.durableObject({
        worker,
        exportName: 'ChannelScheduler',
      }),
      AI: bindings.ai(),
      LOADER: bindings.workerLoader(),
      MODEL_ID: bindings.text(
        process.env.MODEL_ID ?? '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
      ),
      OPENAI_BASE_URL: bindings.text(endpoint),
      ...(endpoint && { MODEL_API_KEY: bindings.secret() }),
      DISCORD_BOT_TOKEN: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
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
      ChannelScheduler: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
