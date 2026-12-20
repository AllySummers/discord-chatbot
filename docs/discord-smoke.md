# Discord checks

Use synthetic, non-sensitive messages in the configured server. Make sure the bot has the Message Content intent and permission to view, read, send, and react in the selected channels.

1. Confirm `/health` responds and `/admin/gateway/status` reports `ready`. Admin endpoints require the configured bearer secret.
2. Mention the bot and check that it shows typing and replies. Reply to it without a ping and check that the follow-up works. Ask it to react without sending text, and check that no message is posted.
3. In an ambient-enabled channel, send a short burst and check that the bot participates only when it has something useful to add. The agent may remain silent. Verify that bots, webhooks, threads, private channels, and age-restricted channels are ignored.
4. To verify shared memory, explicitly ask the bot to remember a synthetic fact, check recall from a fresh session, then ask it to correct and forget the fact. The memory is shared across allowed channels; deleting a memory does not remove it from old session histories.
5. Check recovery after an approved restart and record what actually happened. Gateway resume is best effort, as described in [gateway.md](gateway.md).

Keep existing Workers, Durable Object storage, and managed memory unless the user explicitly approves their removal.
