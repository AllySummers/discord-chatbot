import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "discord-cma-poc",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      DISCORD_GATEWAY: bindings.durableObject({ worker: "discord-cma-poc", exportName: "DiscordGatewayDO" }),
      INGRESS: bindings.durableObject({ worker: "discord-cma-poc", exportName: "IngressAgent" }),
      DISCORD_BOT_TOKEN: bindings.secret(),
      GATEWAY_BRIDGE_SECRET: bindings.secret(),
      GATEWAY_ADMIN_SECRET: bindings.secret(),
      DISCORD_APPLICATION_ID: bindings.text(process.env.DISCORD_APPLICATION_ID ?? ""),
      DISCORD_GUILD_ID: bindings.text(process.env.DISCORD_GUILD_ID ?? ""),
      DISCORD_CHANNEL_IDS: bindings.text(process.env.DISCORD_CHANNEL_IDS ?? ""),
      PUBLIC_BASE_URL: bindings.text(process.env.PUBLIC_BASE_URL ?? ""),
    },
    exports: {
      IngressAgent: exports.durableObject({ storage: "sqlite" }),
      ChatSdkStateAgent: exports.durableObject({ storage: "sqlite" }),
      DiscordGatewayDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
