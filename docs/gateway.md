# Gateway source and limitations

`src/gateway` is copied from `discord-gateway-cloudflare-do` 0.1.2, recovered from the published source map. Its MIT license is alongside the source. Git commit `efcedc9` contains the original files.

The RPC entry point is `start()`, because `connect()` collides with the Cloudflare stub. The HTTPS forwarder requires a secret distinct from the bot token. An authenticated bridge must verify that secret and translate it to the Chat SDK's expected token internally; never expose the bot token as the bridge secret. Alarm timestamps are checked and rounded up. Failed delivery attempts are counted in status, 408 and 429 are retried, and response bodies and network error text are not logged by the forwarder.

Delivery is **not durable**: the upstream sequence advances before forwarding, retries are bounded and in memory, and a crash or exhausted retries can lose an event. The counter indicates failures but cannot recover a message. A durable, bounded outbox with receiver deduplication is needed before claiming reliable delivery. The retry delay is fixed; it does not honor Retry-After. Gateway logs omit resumable session IDs, remote close reasons, and arbitrary exception text; connection recovery still needs a security review and deployed tests. The unit tests use a mock runtime and do not prove Cloudflare or Discord integration.
