import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { agentTools, provision } from '../mise-tasks/provision';

const options = { name: 'test', model: 'model', prompt: 'prompt' };
const environment = {
  id: 'env',
  config: { type: 'cloud', networking: { type: 'unrestricted' } },
};
const memoryStore = { id: 'memory-store' };
const agent = {
  id: 'agent',
  system: 'prompt',
  model: { id: 'model' },
  mcp_servers: [],
  skills: [],
  multiagent: null,
  tools: agentTools,
};
const setup = () => {
  const environments = {
    create: vi.fn<() => Promise<typeof environment>>(async () => environment),
    retrieve: vi.fn<() => Promise<typeof environment>>(async () => environment),
    update: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  };
  const agents = {
    create: vi.fn<() => Promise<typeof agent>>(async () => agent),
    retrieve: vi.fn<() => Promise<typeof agent>>(async () => agent),
    update: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  };
  const memoryStores = {
    create: vi.fn<() => Promise<typeof memoryStore>>(async () => memoryStore),
    retrieve: vi.fn<() => Promise<typeof memoryStore>>(async () => memoryStore),
  };
  return {
    environments,
    agents,
    memoryStores,
    client: {
      beta: { environments, agents, memoryStores },
    } as unknown as Anthropic,
  };
};

describe('managed agent provisioning', () => {
  it('creates internet-enabled resources once and reuses their saved IDs', async () => {
    const { client, environments, agents, memoryStores } = setup();
    const save = vi.fn<(key: string, value: string) => void>();
    await expect(provision(client, options, save)).resolves.toEqual({
      agentId: 'agent',
      environmentId: 'env',
      memoryStoreId: 'memory-store',
    });
    expect(save.mock.calls).toEqual([
      ['CMA_ENVIRONMENT_ID', 'env'],
      ['CMA_MEMORY_STORE_ID', 'memory-store'],
      ['CMA_AGENT_ID', 'agent'],
    ]);
    expect(environments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { type: 'cloud', networking: { type: 'unrestricted' } },
      }),
    );
    expect(agents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: expect.arrayContaining([
          expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ name: 'web_search', enabled: true }),
              expect.objectContaining({ name: 'web_fetch', enabled: true }),
            ]),
          }),
        ]),
      }),
    );
    expect(memoryStores.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'test shared memory',
        betas: ['agent-memory-2026-07-22'],
      }),
    );
    await provision(
      client,
      {
        ...options,
        agentId: 'agent',
        environmentId: 'env',
        memoryStoreId: 'memory-store',
      },
      save,
    );
    expect(environments.create).toHaveBeenCalledOnce();
    expect(environments.update).not.toHaveBeenCalled();
    expect(agents.create).toHaveBeenCalledOnce();
    expect(agents.update).not.toHaveBeenCalled();
    expect(memoryStores.create).toHaveBeenCalledOnce();
    expect(memoryStores.retrieve).toHaveBeenCalledWith('memory-store');
  });

  it('registers Discord tools on an existing agent that has only the built-ins', async () => {
    const { client, agents } = setup();
    agents.retrieve.mockResolvedValueOnce({
      ...agent,
      tools: agentTools.slice(0, 1),
    });
    await provision(
      client,
      {
        ...options,
        agentId: 'agent',
        environmentId: 'env',
        memoryStoreId: 'memory-store',
      },
      vi.fn(),
    );
    expect(agents.update).toHaveBeenCalledWith(
      'agent',
      expect.objectContaining({
        tools: expect.arrayContaining([
          expect.objectContaining({ type: 'custom' }),
        ]),
      }),
    );
  });

  it('updates an existing limited environment to unrestricted networking', async () => {
    const { client, environments } = setup();
    environments.retrieve.mockResolvedValueOnce({
      ...environment,
      config: { type: 'cloud', networking: { type: 'limited' } },
    });
    await provision(
      client,
      {
        ...options,
        agentId: 'agent',
        environmentId: 'env',
        memoryStoreId: 'memory-store',
      },
      vi.fn(),
    );
    expect(environments.update).toHaveBeenCalledWith(
      'env',
      expect.objectContaining({
        config: { type: 'cloud', networking: { type: 'unrestricted' } },
      }),
    );
  });
});
