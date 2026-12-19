import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { provision } from "../scripts/provision";

const options = { name: "test", model: "model", prompt: "prompt" };
const environment = { id: "env", config: { type: "cloud", networking: { type: "limited", allowed_hosts: [] as string[], allow_mcp_servers: false, allow_package_managers: false } } };
const agent = { id: "agent", system: "prompt", model: { id: "model" }, mcp_servers: [], skills: [], multiagent: null, tools: [{ type: "agent_toolset_20260401", default_config: { enabled: false }, configs: ["bash", "read", "write"].map((name) => ({ name, enabled: true, permission_policy: { type: "always_allow" } })) }] };
const setup = () => {
  const environments = { create: vi.fn(async () => environment), retrieve: vi.fn(async () => environment) };
  const agents = { create: vi.fn(async () => agent), retrieve: vi.fn(async () => agent), update: vi.fn() };
  return { environments, agents, client: { beta: { environments, agents } } as unknown as Anthropic };
};

describe("managed agent provisioning", () => {
  it("creates restricted resources once and reuses their saved IDs", async () => {
    const { client, environments, agents } = setup();
    const save = vi.fn();
    expect(await provision(client, options, save)).toEqual({ agentId: "agent", environmentId: "env" });
    expect(save.mock.calls).toEqual([["CMA_ENVIRONMENT_ID", "env"], ["CMA_AGENT_ID", "agent"]]);
    expect(environments.create).toHaveBeenCalledOnce();
    expect(agents.create).toHaveBeenCalledOnce();
    await provision(client, { ...options, agentId: "agent", environmentId: "env" }, save);
    expect(environments.create).toHaveBeenCalledOnce();
    expect(agents.create).toHaveBeenCalledOnce();
    expect(agents.update).not.toHaveBeenCalled();
  });

  it("rejects an existing environment with unrestricted networking", async () => {
    const { client, environments, agents } = setup();
    environments.retrieve.mockResolvedValueOnce({ ...environment, config: { ...environment.config, networking: { ...environment.config.networking, allowed_hosts: ["example.com"] } } });
    await expect(provision(client, { ...options, environmentId: "env" }, vi.fn())).rejects.toThrow("restricted");
    expect(agents.create).not.toHaveBeenCalled();
  });
});
