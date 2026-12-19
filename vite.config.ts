import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    alias: {
      'discord.js': fileURLToPath(
        new URL('./src/compat/discord-gateway-unavailable.ts', import.meta.url),
      ),
    },
  },
});
