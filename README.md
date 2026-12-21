# Discord + Cloudflare Think

Experimental single-persona Worker, **not deployed or runtime-tested**. `discord-think-poc` has its own SQLite Durable Objects and no custom domain. It is not an upgrade of the previous Worker. The bot can join ordinary conversation, react, answer a mention or pingless reply, or stay silent. **Only Discord tool calls produce visible output**; no automatic posting of reasoning, final text or tool results.

```text
Discord -> patched Discordkit Gateway DO -> private getAgentByName RPC
                                           Conversation (Think, guild:channel/thread)
                                             |-- durable submissions, session, memory
                                             |-- AI SDK model + Computer workspace
                                             |-- guarded Discord REST / MemeGen tools
                                             `-- ChannelScheduler DO -> private RPC
```

## Manual setup (later)

1. Use a separate test bot and synthetic data. Otherwise stop the old Gateway before connecting the same bot. One token per isolate; use a new Worker name/namespace when changing identity. Enable Message Content Intent, View Channel, Read Message History, Send Messages, Add Reactions, Attach Files and Send Messages in Threads as needed.
2. `cp .env.example .env.config` and fill in application/bot ID, guild ID and `DISCORD_CHANNEL_IDS` (comma-separated IDs). Optionally set `DISCORD_OWNER_ID` for recognition, not extra permissions. All three channel lists default to empty. Allowlist only ordinary guild text channels with a suitable shared audience. A public thread needs **both its own ID and its text parent** on the allowlist. DMs, private threads, forums and channels with explicit view/history denials are unsupported.
3. `DISCORD_AMBIENT_CHANNEL_IDS` opts specific allowed IDs into ambient inference. `DISCORD_SHARED_CHANNEL_IDS` is a separate optional subset: **all** listed channels/threads can read one another. Leave blank for current-channel-only reads. Set it only after verifying identical audiences and history permissions. This is an operator assertion, not requester-aware Discord permission calculation. Recheck after permission changes. Don't reuse storage across audiences: previously read content may remain in transcripts, files and summaries.
4. Put only `DISCORD_BOT_TOKEN` and a different random `GATEWAY_ADMIN_SECRET` (at least 32 characters) in ignored `.dev.vars` for local use and `.env.deploy` for deployment. Add `MODEL_API_KEY` only for a configured compatible endpoint. Never put secrets in `.env.config` or the prompt. Use fresh files, not secrets from the old deployment.

```sh
mise install
mise deps
mise run typecheck
mise run lint
mise run build             # cf build
mise run dev               # cf dev; bindings can still reach paid services
# Only after checking Cloudflare account, billing, test bot and unused Worker name:
mise run deploy --dry-run  # cf deploy --dry-run
mise run deploy            # cf deploy --secrets-file .env.deploy
```

Authenticate the **cf** CLI before deployment. The Gateway starts disabled. On the new origin, `GET /health` is public. Use `POST /admin/gateway/start`, `/status` or `/stop` under that same prefix, with `Authorization: Bearer <GATEWAY_ADMIN_SECRET>`. No public agent router, chat, webhook or tool endpoints. Stopping the Gateway does not cancel scheduled or already accepted work. See [Gateway recovery](docs/gateway.md) and the [future smoke checklist](docs/discord-smoke.md).

## Model and limits

`src/model.ts` uses `createAI` from `agents/models/ai-sdk` and `AI` with `MODEL_ID=@cf/deepseek-ai/deepseek-v4.1-flash-1017` (Workers Paid, function calling). Choose another tool-capable `@cf/` ID or set `OPENAI_BASE_URL` to a trusted HTTPS API root including its version path, change `MODEL_ID`, and provide the secret key. The latter uses OpenAI-compatible chat completions, not a Vercel service. A deployed Worker cannot reach your laptop's localhost; no local model, tunnel, vision or arbitrary endpoint discovery is provided. Verify streaming, tool schemas and context length with the chosen provider. All model context, including tool results, goes to that provider. Workers AI requests disable Gateway log collection and caching; check provider/account retention separately.

Per conversation: 6 explicit admissions/minute, 300/day, at most 10 queued or running; ambient 1/minute, 30/day, two-second collection window, two-minute post-write cooldown, no admission while busy. The latest 20 events are bounded locally; at most four short recent excerpts from ten minutes accompany a trigger. No separate classifier. Skipped events don't themselves trigger inference, but excerpts may appear later. Silent turns still cost money.

Turns have a 15-minute deadline from admission, 10 model steps, 2,048 output tokens per generation, no model retries requested, 10 custom calls and 3 writes (including scheduling; typing is separate from writes). Built-in tools are not custom calls. Compaction at 32,000 estimated tokens retains about 8,000 recent tokens and makes an additional bounded model request. Recovery, storage, Dynamic Workers and scheduled turns may incur costs. **No equivalent of the old $0.25 session cap**: configure provider/account limits and monitor usage before enabling ambient participation.

## Tools and persistence

All 19 custom tools are registered with Think via AI SDK tool definitions. Their Zod input schemas are advertised before transformations; dispatch performs validation. Each write targets the triggering channel. Token-bearing attachment URLs are not forwarded: files are metadata-only, marked unavailable. No general web search, URL fetch, host shell, Linux container or personal connectors.

| Tools                                                                                            | Scope                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discord_send_message`, `discord_edit_message`, `discord_delete_message`, `discord_start_typing` | Replies, buttons, selects, V2 layouts and modals. Only own messages can be edited/deleted. Typing is one-shot; it expires naturally, not renewed or explicitly cleared.                                        |
| `discord_add_reaction`, `discord_remove_reaction`                                                | Trigger/source message by default; removes only this bot's reaction.                                                                                                                                           |
| `discord_get_message`, `discord_recent_messages`, `discord_get_channel`, `discord_list_pins`     | Scoped channel ID, mention or link. No cross-guild links.                                                                                                                                                      |
| `discord_list_channels`, `discord_search_messages`, `discord_list_threads`                       | Filtered discovery. Search one authorised channel at a time. Thread listing needs parent and thread in the shared set; archived results filter the requested page.                                             |
| `discord_schedule_create`, `discord_schedule_list`, `discord_schedule_cancel`                    | One-time only, up to 50 pending per channel and 366 days ahead. Channel-visible; only creator cancels. Message mode posts fixed text without inference; agent mode durably submits a task (queue ceiling 100). |
| `meme_search_templates`, `meme_get_template`, `meme_generate`                                    | External MemeGen receives queries and captions. Generated images limited to 8 MiB.                                                                                                                             |

Regular posts allow user mentions only. No automatic reply pings, role or everyone notifications; edits and scheduled posts suppress mentions. Modal submissions bind to the opener and expire after 15 minutes.

**Memory** is a 1,000-token writable SQLite context block per conversation, not per user or guild. Address the bot with `remember ...`, `correct memory ...`, `update memory ...` or `forget ...` directly after the mention or in a reply. A trusted prefix check gates `set_context`; no ambient, interaction or scheduled edits. Anyone in scope can request a change. This checks syntax, not intent, truth or sensitivity. Content selection and not storing sensitive information are behavioural rules, not privacy guarantees. Read-only instructions come from `prompts/agent.md` via Vite `?raw`. Changed blocks use `whenChanged: 'remind'` because the assembled prompt can be cached. For future trusted maintenance inside the class use `await this.context.load()`, `this.context.getBlock('memory')`, `await this.context.setBlock('memory', text)` (empty string to clear), and `await this.context.refreshSystemPrompt()`. No public admin API. Forgetting doesn't erase Discord messages, SQL receipts, historical prompts, compaction, workspace files or logs. No old history or memory is imported.

**Computer** provides persistent file tools in the same DO. Treat files as channel-shared, not a vault. `exec` runs JavaScript in a Dynamic Worker with read-only `/workspace`, no custom modules, host tools, parent bindings or network. `globalOutbound: null` resolves to egress `none` and a loader setting of `globalOutbound: null` in the published backend. Limits include 1 second CPU, 3 seconds default/5 seconds maximum wall time, 64 capability calls and 16 KiB result/stdio limits. File tools can still write independently; no aggregate disk quota. Check account eligibility and sandbox behaviour before use.

## Compatibility notes

Pinned `cf` 1.2.0, Vite plugin 2.2.0, `agents` 0.37.1, Think 0.26.0, Computer 0.11.6, `ai` 7.1.16, `@ai-sdk/provider` 4.0.43, `@ai-sdk/openai-compatible` 3.0.110, Zod 4.6.6. Think brings transitive adapters including `workers-ai-provider`; this Worker uses the Agents SDK provider directly. The compatibility date matches the local plugin's workerd (2026-12-16).

**Peer exception:** Think's [manifest](https://github.com/cloudflare/agents/blob/main/packages/think/package.json) declares `^0.10.0` (below 0.11.0), introduced with the 0.24 Codemode transition. `pnpm-workspace.yaml` overrides just this peer for Think 0.26.0. [Computer 0.11.5+](https://github.com/cloudflare/computer/blob/main/packages/computer/CHANGELOG.md) removes a recursive `exec` input schema some providers reject. Think's `Workspace` and `createAITools` calls and our backend options match the new package. We don't use detached execution, replay or custom host modules. This is outside the declared range and has only been checked statically. Verify tool execution and isolation before live use. Recheck or remove the override on upgrade. To return to the declared pairing **before deployment**, pin Computer 0.10.0, remove the peer override and run `pnpm install --strict-peer-dependencies`; don't assume stored workspaces can be downgraded.

References: [Think](https://developers.cloudflare.com/agents/harnesses/think/), [submissions](https://developers.cloudflare.com/agents/harnesses/think/programmatic-submissions/), [hooks](https://developers.cloudflare.com/agents/harnesses/think/lifecycle-hooks/), [sessions](https://developers.cloudflare.com/agents/harnesses/think/sessions/), [context](https://developers.cloudflare.com/agents/harnesses/think/context/), [tools](https://developers.cloudflare.com/agents/harnesses/think/tools/), [models](https://developers.cloudflare.com/agents/models/ai-sdk/), [routing](https://developers.cloudflare.com/agents/agent-class/routing/), [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/api-reference/), [cf config](https://developers.cloudflare.com/cf/projects/cloudflare-config/). The migration used Cloudflare's upstream documentation source, examples and published packages. Old harness, permission and stub fixtures are preserved in `tests/historical/` for reference, not executable coverage. No unit, integration or live tests were run for this implementation.
