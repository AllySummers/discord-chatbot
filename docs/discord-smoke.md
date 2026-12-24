# Discord checks

Use synthetic, non-sensitive messages in the configured server. Make sure the bot has the Message Content intent and permission to view, read, send, and react in the selected channels.

1. Confirm `/health` responds and `/admin/gateway/status` reports `ready`. Admin endpoints require the configured bearer secret.
2. Mention the bot in a channel and in a thread, and check that it shows typing and replies in each place. For threads, check View Channel and Send Messages in Threads permissions; private threads additionally require membership or Manage Threads. Reply to it without a ping and check that the follow-up works. Ask it to react without sending text, and check that no message is posted.
3. In an ambient-enabled channel, send a short burst and check that the bot participates only when it has something useful to add. The agent may remain silent. Verify that bot and webhook messages are ignored. Check explicitly addressed messages in another channel the bot can access.
4. To verify shared memory, explicitly ask the bot to remember a synthetic fact, check recall from a fresh session, then ask it to correct and forget the fact. The memory is shared across channels; deleting a memory does not remove it from old session histories.
5. Give the bot Attach Files permission and ask it for a synthetic JSON export as a file, then a generated binary file in a thread. Verify the filenames, downloaded bytes, caption/reply, and that neither appears as chunked chat text. Ask it to send only an attachment as well. Verify that a missing output or denied Attach Files permission produces an error rather than a claimed success.
6. Check recovery after an approved restart and record what actually happened. Gateway resume is best effort, as described in [gateway.md](gateway.md).

Keep existing Workers, Durable Object storage, and managed memory unless the user explicitly approves their removal.
