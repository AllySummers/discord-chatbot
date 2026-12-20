# Gateway source and limitations

`src/gateway` is copied from `discord-gateway-cloudflare-do` 0.1.2, recovered from the published source map. Its MIT license is alongside the source. Git commit `efcedc9` contains the original files.

The RPC entry point is `start()`, because `connect()` collides with the Cloudflare stub. The HTTPS forwarder requires a secret distinct from the bot token. An authenticated bridge must verify that secret. Alarm timestamps are checked and rounded up. Failed delivery attempts are counted in status, 408 and 429 are retried, and response bodies and network error text are not logged by the forwarder.

Delivery is **not durable**: the upstream sequence advances before forwarding, retries are bounded and in memory, and a crash or exhausted retries can lose an event. The counter indicates failures but cannot recover a message. A durable, bounded outbox with receiver deduplication is needed before claiming reliable delivery. The retry delay is fixed; it does not honor Retry-After. Gateway logs omit resumable session IDs, remote close reasons, and arbitrary exception text; connection recovery still needs a security review and deployed tests. The unit tests use a mock runtime and do not prove Cloudflare or Discord integration.

The bridge validates the independent secret and delivers native message-create envelopes to the Worker. Discord REST confirms the channel is an allowed guild text channel. The conversation object records recent context, deduplicates deliveries and enforces admission limits before model calls. Ambient classification runs inside the conversation alarm rather than during Gateway delivery.

The conversation object persists the result of Discord tool executions. If sending a result to CMA fails, a retry reuses the stored result. If the Discord operation was interrupted while its outcome was unknown, the Worker skips the replay and reports the uncertainty. Discord message creates also carry an enforced nonce.

The Gateway Identify payload requests Guilds, Guild Messages and Message Content only. Direct-message and reaction intents are disabled. The [smoke-test checklist](discord-smoke.md) covers the separate live gate.
