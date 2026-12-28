# Discord + Cloudflare Think

Single-persona Discord bot, running live in Discord, though not every feature has been verified there. It deploys to the `duckpond` Worker at `duckpond.ay.ms`. The bot can join ordinary conversation, react, answer a mention or pingless reply, or stay silent. Apart from answers to `/model`, `/models` and `/site`, **only Discord tool calls produce visible output**; no automatic posting of reasoning, final text or tool results.

```text
Discord -> patched Discordkit Gateway DO -> private getAgentByName RPC
                                           Conversation (Think, guild:channel/thread)
                                             |-- durable submissions, session, memory
                                             |-- AI SDK model + Computer workspace
                                             |-- Sandbox DO -> one Linux container per conversation
                                             |-- guarded Discord REST / MemeGen tools, Memeboat and GitHub MCP
                                             `-- Agent Scheduler -> durable callbacks
```

## Manual setup

1. Keep one bot token per Worker. Enable Message Content Intent, View Channel, Read Message History, Send Messages, Add Reactions, Attach Files, Create Polls and Send Messages in Threads as needed.
2. `cp .env.example .env.config` and fill in application/bot ID and `DISCORD_GUILD_IDS`, a comma-separated list of server IDs. Inviting the bot to a server is not enough: it ignores any server not in the list, and changes need a deploy. Optionally set `DISCORD_OWNER_ID` for recognition. Its only extra permission is deleting anyone's [generated site](#generated-sites). The bot works in **every channel and thread it can see in those servers**, including private and new ones. Discord's permissions are the only limit: to keep it out of a channel, deny the bot View Channel there. With Administrator it sees everything. Messages in private channels go to the model provider too. DMs are ignored.
3. By default every one of those channels gets ambient inference, so the bot can join in without being mentioned. Channels it can read but not post in still cost money, so hide those from it. To turn this off everywhere, set `DISCORD_AMBIENT=false` in `.env.config` and deploy. The bot then only answers mentions, replies to it and interactions, and runs scheduled tasks. Other recent messages may still be sent to the model as context. The bot can also **read any channel it can see, from any channel in the same server**, so someone in a public channel can ask it about a private one. Nothing checks whether the person asking has access. What it reads stays in that conversation's transcript, files and summaries, even if permissions change later.
4. Create a GitHub account for the bot and a token for it (see [GitHub](#github)).
5. Put only `DISCORD_BOT_TOKEN`, `GITHUB_TOKEN`, a different random `GATEWAY_ADMIN_SECRET` (at least 32 characters) and, only for [sites on Workers for Platforms](#optional-backend-workers-for-platforms), `SITES_API_TOKEN` in ignored `.dev.vars` for local use and `.env.deploy` for deployment. For Claude, store your Anthropic key in AI Gateway, not in these files (see [Model and limits](#model-and-limits)). Never put secrets in `.env.config` or the prompt.

```sh
mise install
mise deps
mise run typecheck
mise run lint
mise run build             # cf build; needs Docker running, as do dev and deploy
mise run dev               # cf dev; bindings can still reach paid services
# Only after checking Cloudflare account and billing:
mise run deploy --dry-run  # cf deploy --dry-run
mise run deploy            # cf deploy with the secrets in .env.deploy
```

Authenticate the **cf** CLI before deployment. Deploying restarts running conversations and the Gateway so they pick up the new code straight away, which can interrupt a reply in progress. On a new Worker the Gateway starts disabled; later deploys leave it on or off as it was. `GET /health` is public, and so is `GET /sites/<name>` when generated sites are on. Use `POST /admin/gateway/start`, `/status` or `/stop` with `Authorization: Bearer <GATEWAY_ADMIN_SECRET>`. No public agent router, chat, webhook or tool endpoints. Stopping the Gateway does not cancel scheduled or already accepted work. See [Gateway recovery](docs/gateway.md) and the [smoke checklist](docs/discord-smoke.md).

## Model and limits

The model is set in [`src/model.ts`](src/model.ts), not in the environment. `MODELS` lists what a conversation may use and `DEFAULT_MODEL` is what it uses unless another was chosen with `/model`.

**`/models`** shows the current model and lists the available ones. **`/model`** changes it for that channel or thread from the next reply. Pick `Default` to follow `DEFAULT_MODEL` again. Threads don't inherit their channel's choice. Everyone in the channel sees the answers.

Anyone can use `/models`. By default `/model` needs the Manage Channels permission, because models differ in cost. To change who can use either, open **Server Settings > Integrations** in Discord and select the bot. Discord enforces this, and the bot has no check of its own. The Gateway registers both commands every time it connects, with one request per server in `DISCORD_GUILD_IDS`, so they need no separate step after a deploy.

**Claude** runs through Cloudflare AI Gateway with your own Anthropic key, so Anthropic bills your Claude Console account. Before the first deploy:

1. In the Cloudflare dashboard, open **AI > AI Gateway** and select or create the gateway named `default`.
2. Under **Provider Keys**, add your Anthropic key and keep the alias `default`.
3. In the gateway's **Settings**, turn **Unified Billing for third-party providers** off if you only use Claude, so a missing key fails instead of being billed to Cloudflare. OpenAI and Gemini on credits need it on, and so does web search without its own Exa key (see [Tools and persistence](#tools-and-persistence)).

The Worker holds no Anthropic key. To move to Cloudflare billing later, buy AI Gateway credits, delete the stored key and turn that setting on; no code change. Claude Opus 5.6 needs 30-day data retention on the Anthropic account. Replies request prompt caching, effort `medium` and Anthropic's default refusal fallback (not on Haiku). Summaries use effort `low`.

**OpenAI and Gemini** models use the same gateway, by their `openai/...` and `google/...` IDs in `MODELS`. Without a stored key for the provider they are paid from AI Gateway credits (Cloudflare adds a 5% fee to credit purchases), so buy credits and turn **Unified Billing for third-party providers** on. Claude keeps using its stored key, but if that key goes missing it will then fall back to credits too. OpenAI is called through the Responses API with `store: false`; Gemini is called by name, which keeps the thought signatures its tool calls need.

Verify streaming, tool schemas and context length with the chosen model. All model context, including tool results, goes to that provider. Gateway caching is off. Its logs record the model, tokens and cost of each request but not the message text; check provider/account retention separately.

Per conversation: 6 explicit admissions/minute, 300/day, at most 10 queued or running; ambient 1/minute with no daily limit, two-second collection window, two-minute post-write cooldown, no admission while busy. The latest 20 events are bounded locally; at most four short recent excerpts from ten minutes accompany a trigger. No separate classifier. Skipped events don't themselves trigger inference, but excerpts may appear later. Silent turns still cost money.

Turns have a 15-minute deadline from admission, 40 model steps, 8,192 output tokens per generation including thinking, no model retries requested, 20 custom calls and 6 writes (including scheduling; typing is separate from writes). Built-in tools and MCP tools are not custom calls. Compaction at 32,000 estimated tokens retains about 8,000 recent tokens and makes an additional bounded model request. Recovery, storage, Dynamic Workers and scheduled turns may incur costs. **There is no spending cap per conversation**: configure provider/account limits and monitor usage closely, because ambient participation is on in every channel the bot can use unless `DISCORD_AMBIENT` is off.

## Tools and persistence

All custom tools are registered with Think via AI SDK tool definitions. Their Zod input schemas are advertised before transformations; dispatch performs validation. Each write targets the triggering channel. No host shell or personal connectors.

**Web access** uses the Agents SDK's `web_search` and `web_fetch` tools, which work with every model. They have no domain list or per-turn cap of their own, and don't count towards the custom call limit; the 40-step turn limit still applies. Search goes to Exa through the `default` gateway, at $7 (USD) per 1,000 searches from AI Gateway credits, which needs **Unified Billing for third-party providers** on. To be billed by Exa instead, add your Exa key under **Provider Keys** with the alias `default`; no code change. `web_fetch` reads public pages from the Worker and refuses private and local hosts by default. Web content is untrusted and can try to steer the bot.

| Tools                                                                                                                   | Scope                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discord_send_message`, `discord_edit_message`, `discord_delete_message`, `discord_start_typing`                        | Replies, buttons, selects, V2 layouts and modals. Only own messages can be edited/deleted. Typing is one-shot; it expires naturally, not renewed or explicitly cleared. `discord_send_message`, `discord_create_poll`, `meme_generate` and `memeboat_create_meme` are refused unless it is called before each send; scheduled fixed messages are exempt.                                        |
| `discord_create_poll`, `discord_end_poll`                                                                               | Native Discord polls with 2 to 10 answers, open for 1 hour to 32 days. Anyone can ask for one, or ask to end one of the bot's polls early. Discord only takes whole hours, so for a shorter poll the bot posts a one-hour one and schedules itself to end it. Discord posts the results when a poll ends; before or after that, the bot reads Discord's own tally with the message tools below. |
| `discord_add_reaction`, `discord_remove_reaction`                                                                       | Trigger/source message by default; removes only this bot's reaction.                                                                                                                                                                                                                                                                                                                            |
| `discord_get_message`, `discord_get_attachments`, `discord_recent_messages`, `discord_get_channel`, `discord_list_pins` | Any channel the bot can see, by ID, mention or link. No cross-guild links.                                                                                                                                                                                                                                                                                                                      |
| `discord_list_channels`, `discord_search_messages`, `discord_list_threads`                                              | Filtered discovery. Any channel the bot can see. Search covers one channel at a time. Archived thread results are public threads only.                                                                                                                                                                                                                                                          |
| `discord_schedule_create`, `discord_schedule_list`, `discord_schedule_cancel`                                           | One-time only, up to 50 pending per channel and 366 days ahead. Channel-visible; only creator cancels. Message mode posts fixed text without inference; agent mode durably submits a task (queue ceiling 100).                                                                                                                                                                                  |
| `meme_search_templates`, `meme_get_template`, `meme_generate`                                                           | External MemeGen receives queries and captions. Generated images limited to 8 MiB.                                                                                                                                                                                                                                                                                                              |

[Memeboat's MCP server](https://memebo.at/ai) is a second meme source for templates MemeGen lacks, and needs no key. Its two read-only tools are given to the model directly. Its `create_meme` is replaced by the custom `memeboat_create_meme`, which applies the usual typing check, budgets and repeat protection, and attaches the image (8 MiB limit). Memeboat receives queries and captions, publishes every meme on a public page, watermarks images and rate-limits creation by IP.

Regular posts allow user mentions only. No automatic reply pings, role or everyone notifications; edits and scheduled posts suppress mentions. Modal submissions bind to the opener and expire after 15 minutes. Modal buttons stop opening their form 30 days after the message was sent or edited.

**Attachments** on an admitted message, on the message it replies to, and from modal uploads are downloaded by the Worker into `/workspace/attachments/<message ID>/`. The model gets the path, never the token-bearing Discord URL. Only `cdn.discordapp.com` is fetched, up to 20 MiB per file. Larger files, up to 500 MiB, are only listed so they don't hold up the reply. The model can download them with `discord_get_attachments` into the sandbox at `/root/attachments/<message ID>/`, where they last until it goes idle. Large modal uploads go there straight away, because they can't be fetched later. `read` shows images and PDFs up to 3.5 MiB to capable models; larger ones are saved but can't be viewed. Files are shared by the channel and removed once their message is 7 days old, on a later message there. Deleting the Discord message does not remove the copy sooner. Messages read from history only list their attachments; `discord_get_attachments` downloads them the same way, from any message the bot may read. Files from a message already over 7 days old are removed at the next cleanup, which runs at most hourly.

**Memory** is a 1,000-token writable SQLite context block per conversation, not per user or guild. Address the bot with `remember ...`, `correct memory ...`, `update memory ...` or `forget ...` directly after the mention or in a reply. A trusted prefix check gates `set_context`; no ambient, interaction or scheduled edits. Anyone in scope can request a change. This checks syntax, not intent, truth or sensitivity. Content selection and not storing sensitive information are behavioural rules, not privacy guarantees. Read-only instructions come from `prompts/agent.md` via Vite `?raw`. Changed blocks use `whenChanged: 'remind'` because the assembled prompt can be cached. For future trusted maintenance inside the class use `await this.context.load()`, `this.context.getBlock('memory')`, `await this.context.setBlock('memory', text)` (empty string to clear), and `await this.context.refreshSystemPrompt()`. No public admin API. Forgetting doesn't erase Discord messages, SQL receipts, historical prompts, compaction, workspace files or logs.

**Computer** provides persistent file tools in the same DO. Treat files as channel-shared, not a vault. `exec` has two backends, set up in [`src/workspace.ts`](src/workspace.ts).

- `shell` is [just-bash](https://github.com/vercel-labs/just-bash) in a Dynamic Worker, through Computer's experimental `WorkerShellBackend`. It has the usual text tools plus `jq`, `curl` and `git`, and can write to `/workspace`. It cannot run real programs, so no Python, Node or mise. Anyone who can talk to the bot can have it make web requests from the Worker. It holds no secrets, but it can read the channel's files and send them out. Commands stop after 60 seconds. Computer's README asks for the `experimental` compatibility flag; the shell runs without it locally, but this has not been tried deployed.

  Its `git` runs in the conversation's Durable Object rather than the shell's isolate, so each response is capped at 16 MiB and 60 seconds to protect its memory. Only `http(s)` remotes work, and there are no credentials for private repositories or pushing. Clones stay until deleted.

- `codemode` runs JavaScript in a Dynamic Worker with read-only `/workspace`, no custom modules, host tools, parent bindings or network.

For `codemode`, `globalOutbound: null` resolves to egress `none` and a loader setting of `globalOutbound: null` in the published backend. Limits include 1 second CPU, 3 seconds default/5 seconds maximum wall time, 64 capability calls and 16 KiB result/stdio limits. File tools can still write independently; no aggregate disk quota. Check account eligibility and sandbox behaviour before use.

### Sandbox

`sandbox_exec` runs bash as root in a real Linux container ([`src/sandbox.ts`](src/sandbox.ts)), for what the imitation shell can't do: Python, Node, builds and anything mise installs. The [`Dockerfile`](Dockerfile) is mise's official image.

- **Lifetime:** each conversation has one container, started by its first command and reused between turns. It is destroyed with all its files after 5 idle minutes, plus the minute or two Cloudflare takes to count it as idle. Programs left running in the background don't keep it alive.
- **Access:** anyone who can talk to the bot can use it, and people in the same channel share it. It holds no secrets and can't see `/workspace`, except files the bot copies in. Attachments over 20 MiB are saved here.
- **Files:** `sandbox_copy` copies one file at a time to or from the workspace, up to 20 MiB. `discord_send_message` can attach up to 10 files from either place, 20 MiB in total. Paths start with `/workspace/`, or `sandbox:/` for the sandbox.
- **Network:** only web requests on ports 80 and 443 get out, through `SandboxEgress`, so they come from this Worker. There is no list of allowed sites. The `global_fetch_strictly_public` flag makes requests to your own domain pass its firewall and Access rules like anyone else's.
- **Limits:** 5 minutes per command. Commands don't count towards the custom call limit.
- **Cost:** the size is `basic` (1/4 vCPU, 1 GB memory, 4 GB disk). It needs the Workers Paid plan. Beyond the plan's included usage, that is about 3 cents an hour with the CPU busy the whole time, so at most about 70 cents a day per conversation. To change the size, edit `instance` in `src/sandbox.ts`.

This way of running containers (the `durable-object` scheduling policy) is in public beta. It has been tested with local Docker, not deployed.

### GitHub

The bot has its own GitHub account and may do anything that account's token allows. It uses every toolset of [GitHub's MCP server](https://github.com/github/github-mcp-server), with writes on and no approval step, in [insiders mode](https://github.com/github/github-mcp-server/blob/main/docs/insiders-features.md). Insiders features are experimental and can change without notice; to leave, remove `/insiders` from the URL in [`src/github.ts`](src/github.ts). The server has over 100 tools, so the model gets two instead: `github_list_tools` looks up tools and their schemas, and `github_call_tool` runs one. Results are returned in full, whatever their size.

1. Sign up for the account yourself, with its own email address and two-factor authentication. GitHub allows one free machine account per person, and you are responsible for what it does.
2. On **that** account, create a token. A classic token with the `repo`, `workflow`, `delete_repo`, `gist`, `notifications`, `project`, `user` and `read:org` scopes lets it use nearly every tool and contribute to other people's public repositories. A fine-grained token limits it to repositories it owns.
3. Save it as `GITHUB_TOKEN` in `.env.deploy` (and `.dev.vars` for local use). To replace it, change the value and deploy again.

**The token is the only limit.** Anyone who can talk to the bot can direct it, and so can text it reads. GitHub calls don't count towards the custom call and write limits, have no repeat protection and aren't restricted to you. Don't use a token from your own account or add the bot to repositories you wouldn't let the channel change. The Agents SDK stores the token as plain text in each conversation's Durable Object. The shell and the model never receive it, so `git push` from the shell doesn't work.

### Generated sites

`/site create` makes a small web page from a description and replies with its public link, `https://duckpond.ay.ms/sites/<name>`. `/site delete` removes one. Both are **off by default** and have not been tried against Cloudflare. They need Manage Channels unless you change that under **Server Settings > Integrations**.

The model writes one HTML page, and never server code. By default the bot keeps that page in [Workers KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/), and `/sites/<name>` in this Worker returns it.

**KV needs nothing beyond the Workers Paid plan the bot already runs on.** The plan [includes](https://developers.cloudflare.com/kv/platform/pricing/) 10 million reads, 1 million writes and 1 million deletes a month and 1 GB of storage. After that, reads cost $0.50 per million, writes and deletes $5 per million and storage $0.50 per GB a month. Each visit that reaches the Worker is one read, even if the site doesn't exist. The bot's own limits keep it to 30 writes a day and about 5 MB. Writing each page also costs model usage.

To turn sites on:

1. Create a KV namespace used for nothing else: `cf kv namespaces create --title duckpond-sites`.
2. Set `SITES_KV_ID` in `.env.config` to the ID it prints. `cloudflare.config.ts` then binds the namespace as `SITES_KV`.
3. Optionally set `SITES_EXPIRY_DAYS`, from 1 to 999. The default is 30.
4. Run `mise run deploy`. `/site` appears when the Gateway reconnects.

- **Isolation:** pages are untrusted but come from the bot's own domain, so each is served with a [`sandbox` Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox). Its scripts run in an origin of their own, without cookies or storage. Network requests, forms, pop-ups, dialogs and outside files are blocked. It can still link to or redirect visitors to other sites. The headers are in [`src/site-serving.ts`](src/site-serving.ts).
- **Limits:** each person can have 3 sites and make 1 a minute and 5 a day. Everyone together can have 50 sites and make 30 a day. Failed attempts count towards the rate limits. Descriptions are 10 to 1,500 characters and pages up to 100 KB. These are in [`src/sites.ts`](src/sites.ts). Visits have no rate limit.
- **Content:** anyone can open a site, and nobody reviews it first. The model is told not to imitate real sites or ask for personal details, but nothing checks that.
- **Expiry:** KV deletes a page after `SITES_EXPIRY_DAYS`, which also frees its name and its maker's place. Changing the setting affects only new sites.
- **Deleting:** a site's maker or `DISCORD_OWNER_ID` can delete it. To change one, delete it and make it again. The old page can stay visible for a couple of minutes, because [KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/) and browsers each cache it for about a minute. If you delete a page straight from KV, the bot counts it until it expires or `/site delete` is run.
- **Turning it off:** clear `SITES_KV_ID` and deploy. Links stop working, and the pages stay in KV until they expire.

#### Optional backend: Workers for Platforms

This keeps each page as a Worker of its own instead. It does nothing more for today's static pages, but would suit sites that run their own server code. [`src/site-platform.ts`](src/site-platform.ts) wraps the page in a Worker that only returns it, and uploads that to a [dispatch namespace](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/how-workers-for-platforms-works/).

**Workers for Platforms is a separate purchase**, not part of the $5 Workers Paid plan. It is [$25 a month](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) (USD) with 1,000 scripts, 20 million requests and 60 million CPU milliseconds included. To use it:

1. Buy it in the Cloudflare dashboard under **Workers for Platforms**.
2. Create a namespace used for nothing else, because an upload replaces any Worker with the same name: `cf workers-for-platforms dispatch-namespaces create --name duckpond-sites-staging`. Leave out `--trusted-workers`.
3. Under **Account API Tokens**, create a token with only the [Workers Namespace Editor](https://developers.cloudflare.com/workers/authorization/workers-for-platforms/) role, scoped to that namespace. Save it as `SITES_API_TOKEN` in `.env.deploy`.
4. In `.env.config`, set `SITES_BACKEND=platform`, `SITES_NAMESPACE` to the namespace's name and `SITES_ACCOUNT_ID` to your Cloudflare account ID, then deploy.

The limits and browser restrictions are the same. The differences:

- A site's Worker has no bindings or secrets. Each visit may use [10 ms of CPU and 1 subrequest](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/).
- Sites don't expire. To remove every site at once, use Cloudflare's API to [delete Workers by tag](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/platform-examples/): `discord-site`, or `user-<Discord user ID>` for one person's. The bot still counts sites removed that way until `/site delete` is run for each.
- To turn it off, clear `SITES_BACKEND` and deploy. The sites stay in the namespace until you delete them.

Delete existing sites before switching backends. They aren't moved, their links stop working and the bot still counts them.

## Compatibility notes

Pinned `cf` 1.4.0, Vite plugin 2.2.3, `agents` 0.38.1, Think 0.26.1, Computer 0.11.6, `just-bash` 3.6.5 and `@platformatic/vfs` 0.5.0 (needed by its shell and git), `ai` 7.1.20, `@ai-sdk/anthropic` 4.0.128, `@ai-sdk/openai` 4.0.144, `@ai-sdk/provider` 4.0.43, Zod 4.6.7. Think brings transitive adapters including `workers-ai-provider`; this Worker routes models through the Agents SDK provider. The compatibility date matches the local plugin's workerd (2026-12-16).

**Peer exception:** Think's [manifest](https://github.com/cloudflare/agents/blob/main/packages/think/package.json) declares `^0.10.0` (below 0.11.0), introduced with the 0.24 Codemode transition. We use the newer release anyway, so pnpm warns about this peer on install. [Computer 0.11.5+](https://github.com/cloudflare/computer/blob/main/packages/computer/CHANGELOG.md) removes a recursive `exec` input schema some providers reject. Think's `Workspace` and `createAITools` calls and our backend options match the new package. We don't use detached execution, replay or custom host modules. This is outside the declared range and has only been checked statically. Verify tool execution and isolation before live use. Recheck the range when upgrading Think. To return to the declared pairing **before deployment**, pin Computer 0.10.0 and run `pnpm install --strict-peer-dependencies`; don't assume stored workspaces can be downgraded.

References: [Think](https://developers.cloudflare.com/agents/harnesses/think/), [submissions](https://developers.cloudflare.com/agents/harnesses/think/programmatic-submissions/), [hooks](https://developers.cloudflare.com/agents/harnesses/think/lifecycle-hooks/), [sessions](https://developers.cloudflare.com/agents/harnesses/think/sessions/), [context](https://developers.cloudflare.com/agents/harnesses/think/context/), [tools](https://developers.cloudflare.com/agents/harnesses/think/tools/), [models](https://developers.cloudflare.com/agents/models/ai-sdk/), [routing](https://developers.cloudflare.com/agents/agent-class/routing/), [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/api-reference/), [cf config](https://developers.cloudflare.com/cf/projects/cloudflare-config/). Local tests cover selected ingress, Discordkit and meme behaviours. They don't replace live Discord and model checks.

## Licence and sharing

[MIT](LICENSE). If you use this, I'd love to see what you make! Please consider linking back here and sharing your changes. Not required, just appreciated 💛
