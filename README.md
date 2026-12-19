# Discord + Claude Managed Agents PoC

A Discord bot on Cloudflare Workers forwards permitted messages to a Claude Managed Agents session and posts the reply. Each allowed text channel gets its own persistent session; queued messages within a channel are processed in order. Pending tasks use Durable Object alarms to poll CMA, so a reply does not depend on the original HTTP request staying open.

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

Set `ANTHROPIC_MODEL` in `.env.config`, then run `mise run provision` to create the dedicated agent, Anthropic-managed environment, and shared memory store. The task records `CMA_AGENT_ID`, `CMA_ENVIRONMENT_ID`, and `CMA_MEMORY_STORE_ID` in `.env.config` and reuses them on later runs. The environment has unrestricted network access; the agent can use the sandbox's bash, read and write tools as well as web search and web fetch. If creation succeeds remotely but a local ID cannot be saved, check the Anthropic console before retrying to avoid creating a duplicate.

The tracked [agent prompt](prompts/agent.md) is synced by the provisioning task. A changed prompt or model creates a new agent version when the task runs. Existing CMA sessions retain their original agent snapshot; new sessions use the latest version. Remove the relevant conversation state only when you intend to start a fresh session.

## Deployment and operation

Choose a disposable Worker name that does not already exist. `mise run deploy --dry-run` validates the configuration without uploading. After approval, deploy with `mise run deploy`; the task supplies `.env.deploy` to `cf`. Deployment can create resources and replace an existing Worker's active traffic, so verify the account and name first.

The Worker exposes `GET /health`, an authenticated Gateway bridge, and `POST /admin/gateway/start`, `/stop` and `/status` controls using a Bearer admin secret. The bridge uses its own secret. See the [Discord smoke-test checklist](docs/discord-smoke.md) for setup and controls. The adapter's built-in Node Gateway listener is disabled for Worker builds; the separate Gateway Durable Object handles the connection.

Only explicitly allowed guild text channels are accepted, and the bot only replies to messages that @mention it. It shows a typing indicator while working and replies inline to the original message without pinging its author or creating a thread. Give the bot Read Message History permission to send inline replies. If the original message was deleted, the answer is posted as a regular channel message. Threads are rejected, even when their parent is allowed. Reactions are ignored. Answers are limited to 1,800 characters and @ characters are neutralized to prevent mentions.

Each CMA session has a $0.25 cumulative budget, and a task times out after 15 minutes. CMA API use and long-lived Durable Objects can incur costs. Inputs sent to CMA remain in its session history; pending inputs are temporarily stored in the channel's Durable Object until submitted. A persistent Anthropic memory store is attached to each new session and is shared by all users and allowed channels in the configured guild. The agent only saves notes when explicitly asked and must not store secrets, credentials, or sensitive personal information. Treat anything saved there as visible to other users of the bot. Anthropic memory-store data is subject to Anthropic's retention and access controls.

This is a small PoC, not an exactly-once delivery system. A Gateway event can be lost on forwarding failure; an interrupted CMA submission or Discord post may also lead to a failed or duplicate reply. The [Gateway notes](docs/gateway.md) describe the remaining limitations. A live smoke test confirmed a Discord reply, same-channel follow-up recall, and a sandbox task whose reply arrived after approximately one minute.
