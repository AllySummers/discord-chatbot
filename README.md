# Discord + Claude Managed Agents PoC

This is an early Gateway echo experiment. It does not yet call Claude Managed Agents, and has not been tested against Discord or deployed. Do not treat delivery as reliable or use private data.

Install the pinned tools with mise, then run:

```sh
mise run install
mise run typecheck
mise run test
mise run build
mise run dev
```

The Worker exposes `GET /health`, an authenticated Gateway bridge, and authenticated Gateway start, stop and status controls. It sends a fixed acknowledgement to permitted ordinary messages; no conversation content is echoed. Only explicitly allowed guild text channels are accepted. Threads are rejected, even when their parent is allowed. The Discord adapter may create a new thread in response to a direct mention; follow-up messages in that thread are currently rejected. Reactions are ignored.

Put `POC_WORKER_NAME`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_IDS` (comma-separated text channel IDs) and `PUBLIC_BASE_URL` in the ignored `.env.config` file; copy `.env.example` to create it. Mise loads this file for project tasks. The public base URL must be a fixed HTTPS origin for the deployed Worker; the Gateway cannot forward to localhost. A non-workers.dev hostname is configured as a Worker custom domain, so it must belong to an active zone in the selected Cloudflare account. These are ordinary configuration values, not credentials. Provide `DISCORD_BOT_TOKEN`, `GATEWAY_BRIDGE_SECRET`, and `GATEWAY_ADMIN_SECRET` via ignored `.dev.vars` for local testing and Cloudflare secret facilities for deployment. Each independent Gateway secret must be at least 32 characters and must differ from the other secret and the bot token. Never commit credentials.

With the admin secret, `POST /admin/gateway/start`, `POST /admin/gateway/stop`, and `POST /admin/gateway/status` use a Bearer authorization header. The bridge accepts only the separate bridge secret. Do not expose the bot token as either secret. Never provide the secret as a command-line argument in a shared shell history.

The adapter's built-in Node Gateway listener is disabled for Worker builds; the separate Gateway Durable Object is responsible for that connection. The imported Gateway implementation, build shim and known event-loss window are described in [docs/gateway.md](docs/gateway.md). Live deployment, cloud resource provisioning, and paid testing require operator approval. A local health or synthetic policy test is not a live Discord test.

Before any deployment, choose a disposable Worker name that does not already exist and set it as `POC_WORKER_NAME` in `.env.config`; the default name is for local development. Set the other ordinary configuration values in that file. The build embeds those values, so changing them requires a new build. After operator approval, place the three secret values in an ignored `.env.deploy` file and deploy with `mise run deploy`. The secrets file must contain only the intended deployment secrets and should be deleted when no longer needed. A deploy can create resources and replace an existing Worker's active traffic; confirm the account and name first. The deployment has not yet been exercised.

The tracked [agent prompt](prompts/agent.md) and budgeted Managed Agents API boundary are preparation only: they are not wired into Discord, and no agent, environment, session, webhook, or memory store has been provisioned. The boundary expects a server-owned session mapping, which is not implemented yet. The configured session budget is a cumulative session ceiling, not a per-message limit.

See the [disposable Discord smoke-test checklist](docs/discord-smoke.md) for setup, test steps and cleanup.
