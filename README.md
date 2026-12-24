# Discord + Claude Managed Agents PoC

A Discord bot on Cloudflare Workers participates in permitted text channels through Claude Managed Agents (CMA). Each channel and thread has an ordered queue and its own CMA session. The bot can send messages, react, or stay silent.

Install the pinned tools with mise, then run:

```sh
mise deps
mise run typecheck
mise run test
mise run build
mise run dev
```

## Setup

Copy `.env.example` to the ignored `.env.config` and fill in the Discord application and guild ID. The Worker name (`discord-cma-poc`) and HTTPS origin (`https://duckpond.ay.ms`) are set in `cloudflare.config.ts`. The origin's non-workers.dev hostname is configured as a Worker custom domain and must belong to an active zone in the Cloudflare account. Put `DISCORD_BOT_TOKEN`, `GATEWAY_ADMIN_SECRET`, `ANTHROPIC_API_KEY`, and `ANTHROPIC_WEBHOOK_SIGNING_KEY` in the ignored `.env.deploy` file. The Gateway admin secret must be at least 32 characters and differ from the bot token. For local development, use an ignored `.dev.vars` file with the same secret bindings. Never commit credentials.

Set `ANTHROPIC_MODEL` in `.env.config`, then run `mise run deploy` to provision the dedicated agent, Anthropic-managed environment, and shared memory store before deploying. You can also run `mise run provision` separately. The [task](mise-tasks/provision.ts) records `CMA_AGENT_ID`, `CMA_AGENT_REVISION`, `CMA_ENVIRONMENT_ID`, and `CMA_MEMORY_STORE_ID` in `.env.config` and reuses them on later runs. The environment has unrestricted network access; the agent can use the sandbox's bash, read and write tools as well as web search and web fetch. If creation succeeds remotely but a local ID cannot be saved, check the Anthropic console before retrying to avoid creating a duplicate.

The [agent prompt](prompts/agent.md), model, and tool definitions are synced by provisioning. The Worker starts a fresh session in each channel after the provisioned agent revision, environment, or memory store changes, once its current turn finishes. The persistent shared memory store remains attached. Each deployment provisions first and reloads the saved IDs and agent revision before uploading the Worker. If provisioning fails, deployment stops. The Gateway and Conversation Durable Object names are preserved for in-place upgrades. The existing ingress namespace stores webhook routes, and the unused Chat SDK namespace remains declared so its storage is not deleted. Stop the old Gateway before deploying this version, then explicitly start the new Gateway; its session state uses a new format. Existing channel sessions are registered for webhook routing when they next start a turn. Finish any in-flight turns before deploying this change, because their existing sessions have not yet been registered. A different Worker has different Durable Object storage and does not automatically inherit those mappings.

Set `DISCORD_AMBIENT_CHANNEL_IDS` to a comma-separated list of channel or thread IDs to opt them into ambient participation. A parent channel opt-in does not automatically include its threads. Leave it blank for explicit-only operation. Mentions and replies to the bot, including pingless replies, start an agent turn directly. Eligible ambient messages are batched for two seconds and sent with bounded recent context and the time of the bot’s last action. The same managed agent decides whether to participate or stay silent; there is no separate classifier. Ambient turns use the managed agent and can incur costs even when it remains silent.

Each channel allows up to six explicit turns per rolling minute and 300 per rolling day. Ambient participation admits at most one candidate per minute and 30 per day, and waits at least two minutes after a successful bot write. Ambient candidates are skipped while another turn is queued or active. Discord messages from bots, webhooks, DMs, and messages outside the configured guild are excluded.

The agent can create and edit Discord components using Discord.js builders, including buttons, select menus and V2 layouts. It can attach a preconfigured modal form to a button; submissions return to the channel conversation. Regular component clicks and modal submissions are acknowledged immediately and queued as explicit channel turns; they share the usual explicit-turn admission limits. Modal buttons open their forms immediately, and submissions expire 15 minutes after opening.

Every visible action requires a Discord tool call. CMA can send a plain message, file attachment, or inline reply, add or remove its own reactions, and edit or delete its own messages. Writes target the triggering channel and are capped at three per turn. Posts allow user mention notifications; role and everyone mentions are suppressed. Edits disable mention notifications. Read tools can discover channels and threads, search messages, navigate message history, and retrieve pins and channel metadata wherever the bot has Discord access. Search and discovery target the configured guild; direct channel reads can access other guilds the bot can access. These tools use the bot’s permissions, which may be broader than the requesting user’s permissions. The bot needs the Discord permissions for the actions it takes, including View Channel and Send Messages in Threads for thread replies. Private threads also require membership or Manage Threads; locked threads may restrict replies. Enable Message Content Intent to provide channel context.

## Scheduling

The bot can create, list, and cancel one-time actions in the current channel. It can post exact text or wake the agent to carry out a task. The creator can cancel a pending action; everyone in the channel can list its details. Ask for a time with a time zone: schedules accept timestamps with explicit offsets up to 366 days ahead. Recurring schedules are not yet supported. At most 50 pending actions are allowed per channel.

Cloudflare's Scheduler stores actions in a separate per-channel Durable Object. Due actions are handed to the ordered channel queue and may run later if another turn is active. Handoffs are deduplicated. A fixed Discord message interrupted after its send begins is not retried because its outcome may be unknown; failures are logged. Agent actions consume the normal CMA session budget. Scheduled messages do not notify mentions.

## Deployment and operation

`mise run deploy --dry-run` validates the configuration without provisioning or uploading. After approval, deploy with `mise run deploy`; the task supplies `.env.deploy` to `cf`. Deployment can create resources and replace an existing Worker's active traffic, so verify the account and hardcoded name first.

For webhook delivery, register `/webhooks/anthropic` on `https://duckpond.ay.ms` in the Claude Console workspace used by the bot. Subscribe to `session.status_idled`, `session.status_terminated`, `session.budget_reached`, and `session.deleted`. Save the signing secret as `ANTHROPIC_WEBHOOK_SIGNING_KEY` in the ignored `.env.deploy` file. Enable the endpoint after deploying the handler. Redeploying to the same URL does not require a new key.

Signed Anthropic webhooks wake the queue when turns pause for tools or finish. The signing key is required before starting a turn. Fallback checks run three and ten minutes after a turn starts. The agent can start a typing indicator for any turn, and alarms refresh it until the turn ends. An alarm checks at the 15-minute deadline and clears a stuck turn if needed. Tool and lifecycle logs omit chat content.

The Worker exposes `GET /health` and authenticated `POST /admin/gateway/start`, `/stop` and `/status` controls. Gateway messages reach their channel objects through private RPC; there is no HTTP event injection endpoint. See the [Discord smoke-test checklist](docs/discord-smoke.md) for live verification.

Each CMA session has a $0.25 cumulative budget, and a task times out after 15 minutes. CMA API use and long-lived Durable Objects can incur costs. Inputs sent to CMA remain in its session history; pending inputs are temporarily stored in the channel's Durable Object until submitted. A persistent Anthropic memory store is attached to each new session and is shared by all users and channels in the configured guild. The agent only saves notes when explicitly asked and must not store secrets, credentials, or sensitive personal information. Treat anything saved there as visible to other users of the bot. Ask the agent to save, correct, or delete a shared memory explicitly. Deleting a memory does not erase facts from previous session histories. Anthropic memory-store data is subject to Anthropic's retention and access controls.

The Gateway can lose events if handoff retries are exhausted or if it restarts after receiving an event but before the channel object accepts it. The Worker keeps recent message IDs and tool execution records for seven days, removing expired entries as it processes traffic. An interrupted Discord write with an unknown outcome is not repeated. Read more about [Gateway delivery and retry behavior](docs/gateway.md).

## Verification status

The local suite covers policy, direct Gateway routing, simulated reconnect and cross-restart session restoration, scoped Discord tools, idempotency, signed webhooks, and CMA queue handling. The Worker builds with `cf build`. Local workerd has been checked for health, the absent injection route, and authenticated Gateway status RPC. A live main-Worker test confirmed Gateway connection, signed webhook handling, a direct reply, and the typing indicator. Ambient participation, a long-running sandbox task, and memory recall in a fresh session have not yet been verified live; see the [Discord checks](docs/discord-smoke.md).

Discord attachments up to 20 MiB each are uploaded to Anthropic and mounted in the channel session. JPEG, PNG, GIF, and WebP attachments are also sent as image content. If an attachment cannot be forwarded, the agent receives an error in its message context. Uploaded files are retained by Anthropic according to its file retention rules. Attachment-only messages follow the same channel eligibility and admission limits as text messages.

Outbound files use Discord's normal multipart message upload. The bot needs the **Attach Files** permission in the destination channel. `discord_send_message` can attach up to 10 files (8 MiB total) with optional text and an inline reply. Supply `attachments: [{"filename":"export.json","text":"..."}]` for exact UTF-8 text, or omit `text` to send a generated file in `/mnt/session/outputs/` via the [CMA Files API](https://platform.claude.com/docs/en/managed-agents/files). Generated files must have unique basenames and are resolved only within the channel's server-owned CMA session. File uploads count as a normal Discord write, preserve mention/nonce handling, and cannot be combined with Components V2. Deploy via `mise run deploy` to provision the updated agent tool schema and prompt.
