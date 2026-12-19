import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";

const mocks = vi.hoisted(() => ({ webhook: vi.fn(async () => new Response(null, { status: 200 })) }));

vi.mock("agents", () => ({
  Agent: class {
    env: unknown;
    constructor(_ctx: unknown, env: unknown) { this.env = env; }
  },
}));
vi.mock("agents/chat-sdk", () => ({ createChatSdkState: () => ({}) }));
vi.mock("@chat-adapter/discord", () => ({ createDiscordAdapter: () => ({}) }));
vi.mock("chat", () => ({
  ConsoleLogger: class {},
  Chat: class {
    webhooks = { discord: mocks.webhook };
    onNewMessage = () => {};
    onNewMention = () => {};
    onSubscribedMessage = () => {};
  },
}));

import { IngressAgent } from "../src/chat";

const env = {
  DISCORD_BOT_TOKEN: "bot-token", DISCORD_APPLICATION_ID: "app",
  DISCORD_GUILD_ID: "guild", DISCORD_CHANNEL_IDS: "channel",
} as Env;
const event = { type: "GATEWAY_MESSAGE_CREATE", timestamp: 1, data: { id: "message", guild_id: "guild", channel_id: "channel", author: { id: "user" } } };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); mocks.webhook.mockClear(); });

describe("private ingress", () => {
  it("checks authoritative channel metadata before dispatching with an internal bot token", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: "channel", guild_id: "guild", type: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    expect(await ingress.receive(event)).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = mocks.webhook.mock.calls[0]?.[0] as Request;
    expect(request.headers.get("x-discord-gateway-token")).toBe("bot-token");
    expect(await request.json()).toEqual(event);
  });

  it("ignores other guilds, bots and threads before handing anything to the SDK", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: "channel", guild_id: "guild", type: 11 }));
    vi.stubGlobal("fetch", fetchMock);
    const ingress = new IngressAgent({} as DurableObjectState, env);
    ingress.onStart();
    expect(await ingress.receive({ ...event, data: { ...event.data, guild_id: "elsewhere" } })).toBe(204);
    expect(await ingress.receive({ ...event, data: { ...event.data, author: { id: "bot", bot: true } } })).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await ingress.receive(event)).toBe(204);
    expect(mocks.webhook).not.toHaveBeenCalled();
  });
});
