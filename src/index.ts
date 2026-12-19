import { Hono } from "hono";

export { DiscordGatewayDO } from "./gateway/durable-object";

const app = new Hono();

app.get("/health", (c) => c.json({ status: "ok" }));

export default app;
