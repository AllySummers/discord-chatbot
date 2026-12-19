import { bindings, defineConfig, exports } from "cf/config";

const workerName = process.env.POC_WORKER_NAME ?? "discord-cma-poc";
const publicOrigin = process.env.PUBLIC_BASE_URL;
const hostname = publicOrigin ? new URL(publicOrigin).hostname : "";

export default defineConfig({
  worker: {
    name: workerName,
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    domains: hostname && !hostname.endsWith(".workers.dev") ? [hostname] : [],
    env: {
      DISCORD_GATEWAY: bindings.durableObject({ worker: workerName, exportName: "DiscordGatewayDO" }),
      INGRESS: bindings.durableObject({ worker: workerName, exportName: "IngressAgent" }),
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
