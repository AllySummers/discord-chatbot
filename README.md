# Discord + Claude Managed Agents PoC

This project is an early scaffold. It does not yet connect to Discord, receive events, invoke Claude Managed Agents, or provide administrative controls. Do not deploy it as a working bot.

Install the pinned tools with mise, then run:

```sh
mise run install
mise run typecheck
mise run test
mise run build
mise run dev
```

The Worker currently exposes only `GET /health`. The Gateway Durable Object is exported and configured with SQLite storage, but is not reachable through a public control route. Local tests use a mock Workers runtime and do not establish Discord or Cloudflare compatibility.

The imported Gateway implementation and its known event-loss window are described in [docs/gateway.md](docs/gateway.md). A live deployment, resource provisioning, and paid testing require operator approval. Never put credentials in source control.
