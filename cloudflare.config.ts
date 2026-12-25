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
      AI: bindings.ai(),
      LOADER: bindings.workerLoader(),
      // Bind these only when set: a bundled OpenAI provider reads
      // OPENAI_BASE_URL at startup and rejects an empty string.
      ...(endpoint && {
        OPENAI_BASE_URL: bindings.text(endpoint),
        MODEL_API_KEY: bindings.secret(),
      }),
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
    },
  },
});
