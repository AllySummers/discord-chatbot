import { defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "discord-cma-poc",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    exports: {
      DiscordGatewayDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
