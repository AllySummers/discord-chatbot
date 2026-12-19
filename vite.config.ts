import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    alias: { "discord.js": fileURLToPath(new URL("./src/compat/discord-gateway-unavailable.ts", import.meta.url)) },
  },
});
