import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { createCmaClient } from "../src/cma";

const setup = () => {
  const create = vi.fn(async () => ({ id: "session" }));
  const send = vi.fn(async () => ({}));
  const client = { beta: { sessions: { create, events: { send } } } } as unknown as Anthropic;
  const cma = createCmaClient(client, { agentId: "agent", environmentId: "environment", maxCostCents: 25 });
  return { cma, create, send };
};

describe("managed-agent API boundary", () => {
  it("creates a budgeted session and submits follow-ups to its server-provided ID", async () => {
    const { cma, create, send } = setup();
    await cma.createSession("user", "synthetic input");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      agent: "agent", environment_id: "environment",
      budget: { type: "limit", max_list_cost: { amount: "25", currency: "USD" } },
      initial_events: [{ type: "user.message", content: [{ type: "text", text: JSON.stringify({ discord_user_id: "user", message: "synthetic input" }) }] }],
    }));
    await cma.sendMessage("server-session", "user", "follow-up");
    expect(send).toHaveBeenCalledWith("server-session", expect.objectContaining({ events: expect.any(Array) }));
  });

  it("rejects unbudgeted sessions and invalid input before calling the API", async () => {
    const { cma, create, send } = setup();
    expect(() => createCmaClient({} as Anthropic, { agentId: "agent", environmentId: "env", maxCostCents: 0 })).toThrow();
    await expect(cma.createSession("", "hello")).rejects.toThrow();
    await expect(cma.sendMessage("", "user", "hello")).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
