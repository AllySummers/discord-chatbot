# Discord + Claude Managed Agents PoC

A Discord bot on Cloudflare Workers forwards permitted messages to a Claude Managed Agents session and posts the reply. Each allowed text channel gets its own persistent session; queued messages within a channel are processed in order. A signed Anthropic webhook wakes pending tasks without keeping the original HTTP request open.

Install the pinned tools with mise, then run:

```sh
mise deps
mise run typecheck
mise run test
mise run build
mise run dev
```

## Setup

Copy `.env.example` to the ignored `.env.config` and fill in the Worker name, Discord application, guild and channel IDs, and the HTTPS origin. A non-workers.dev hostname is configured as a Worker custom domain and must belong to an active zone in the Cloudflare account. Put `DISCORD_BOT_TOKEN`, `GATEWAY_BRIDGE_SECRET`, `GATEWAY_ADMIN_SECRET` and `ANTHROPIC_API_KEY` in the ignored `.env.deploy` file. The two independent Gateway secrets must each be at least 32 characters and differ from each other and the bot token. For local development, use an ignored `.dev.vars` file with the same secret bindings. Never commit credentials.

Set `ANTHROPIC_MODEL` in `.env.config`, then run `mise run provision` to create the dedicated agent, Anthropic-managed environment, and shared memory store. The [task](mise-tasks/provision.ts) records `CMA_AGENT_ID`, `CMA_ENVIRONMENT_ID`, and `CMA_MEMORY_STORE_ID` in `.env.config` and reuses them on later runs. The environment has unrestricted network access; the agent can use the sandbox's bash, read and write tools as well as web search and web fetch. If creation succeeds remotely but a local ID cannot be saved, check the Anthropic console before retrying to avoid creating a duplicate.

The tracked [agent prompt](prompts/agent.md) is synced by the provisioning task. A changed prompt or model creates a new agent version when the task runs. Existing CMA sessions retain their original agent snapshot; new sessions use the latest version. Remove the relevant conversation state only when you intend to start a fresh session.

CMA has five Discord tools: get a message, read recent messages, get channel information, list pins, and add a reaction. The Worker calls Discord through `@discordjs/rest`; no MCP server or extra Gateway client is needed. Reads can target public text channels in the configured guild, even outside the channels where the bot answers mentions. The bot and `@everyone` need View Channel and Read Message History. The tools reject age-restricted channels and channels with explicit role or member denies on either permission. Enable Message Content Intent for message text. Retrieved content is sent to CMA and can remain in its session history. Reactions target only the triggering message and accept Unicode and custom Discord emoji, including animated emoji, that the bot has permission to use. If the agent doesn't already have these tools, re-run `mise run provision` and start a fresh CMA session.

Tool errors distinguish Discord API rejections (with HTTP status and Discord error code when available) from failures reaching the Worker tool handler. For the latter, check the Worker logs.

## Deployment and operation

Choose a disposable Worker name that does not already exist. `mise run deploy --dry-run` validates the configuration without uploading. After approval, deploy with `mise run deploy`; the task supplies `.env.deploy` to `cf`. Deployment can create resources and replace an existing Worker's active traffic, so verify the account and name first.

For webhook delivery, register `/webhooks/anthropic` on `PUBLIC_BASE_URL` in the Claude Console workspace used by the bot. Subscribe to `session.status_idled`, `session.status_terminated`, `session.budget_reached`, and `session.deleted`. Save the signing secret as `ANTHROPIC_WEBHOOK_SIGNING_KEY` in the ignored `.env.deploy` file. Enable the endpoint after deploying the handler. Redeploying to the same URL does not require a new key.

With the signing key configured, the bot checks for replies and paused tool calls when a webhook arrives. The Durable Object alarm refreshes Discord typing and checks Claude once at the 15-minute deadline if the reply is still pending. Without a key, the bot polls Claude while waiting, which also supports local development without a public endpoint.

The Worker exposes `GET /health`, an authenticated Gateway bridge, and `POST /admin/gateway/start`, `/stop` and `/status` controls using a Bearer admin secret. The bridge uses its own secret. See the [Discord smoke-test checklist](docs/discord-smoke.md) for setup and controls. The adapter's built-in Node Gateway listener is disabled for Worker builds; the separate Gateway Durable Object handles the connection.

Only explicitly allowed guild text channels are accepted as conversation entry points, and the bot only replies to messages that @mention it. It shows a typing indicator while working and replies inline to the original message without pinging its author or creating a thread. Give the bot Read Message History permission to send inline replies. If the original message was deleted, the answer is posted as a regular channel message. Threads are rejected, even when their parent is allowed. Incoming reaction events are ignored. Answers are limited to 1,800 characters and @ characters are neutralized to prevent mentions.

Each CMA session has a $0.25 cumulative budget, and a task times out after 15 minutes. CMA API use and long-lived Durable Objects can incur costs. Inputs sent to CMA remain in its session history; pending inputs are temporarily stored in the channel's Durable Object until submitted. A persistent Anthropic memory store is attached to each new session and is shared by all users and allowed channels in the configured guild. The agent only saves notes when explicitly asked and must not store secrets, credentials, or sensitive personal information. Treat anything saved there as visible to other users of the bot. Anthropic memory-store data is subject to Anthropic's retention and access controls.

This is a small PoC, not an exactly-once delivery system. A Gateway event can be lost on forwarding failure; an interrupted CMA submission or Discord post may also lead to a failed or duplicate reply. The [Gateway notes](docs/gateway.md) describe the remaining limitations. A live smoke test confirmed a Discord reply, same-channel follow-up recall, and a sandbox task whose reply arrived after approximately one minute.
