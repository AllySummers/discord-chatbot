import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { provision } from '../scripts/provision';

const options = { name: 'test', model: 'model', prompt: 'prompt' };
const environment = {
  id: 'env',
  config: { type: 'cloud', networking: { type: 'unrestricted' } },
};
const agent = {
  id: 'agent',
  system: 'prompt',
  model: { id: 'model' },
  mcp_servers: [],
  skills: [],
  multiagent: null,
  tools: [
    {
      type: 'agent_toolset_20260401',
      default_config: { enabled: false },
      configs: ['bash', 'read', 'write', 'web_search', 'web_fetch'].map(
        (name) => ({
          name,
          enabled: true,
          permission_policy: { type: 'always_allow' },
        }),
      ),
    },
  ],
};
const setup = () => {
  const environments = {
    create: vi.fn(async () => environment),
    retrieve: vi.fn(async () => environment),
    update: vi.fn(),
  };
  const agents = {
    create: vi.fn(async () => agent),
    retrieve: vi.fn(async () => agent),
    update: vi.fn(),
  };
  return {
    environments,
    agents,
    client: { beta: { environments, agents } } as unknown as Anthropic,
  };
};

describe('managed agent provisioning', () => {
  it('creates internet-enabled resources once and reuses their saved IDs', async () => {
    const { client, environments, agents } = setup();
    const save = vi.fn();
    await expect(provision(client, options, save)).resolves.toEqual({
      agentId: 'agent',
      environmentId: 'env',
    });
    expect(save.mock.calls).toEqual([
      ['CMA_ENVIRONMENT_ID', 'env'],
      ['CMA_AGENT_ID', 'agent'],
    ]);
    expect(environments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { type: 'cloud', networking: { type: 'unrestricted' } },
      }),
    );
    expect(agents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [
          expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ name: 'web_search', enabled: true }),
              expect.objectContaining({ name: 'web_fetch', enabled: true }),
            ]),
          }),
        ],
      }),
    );
    await provision(
      client,
      { ...options, agentId: 'agent', environmentId: 'env' },
      save,
    );
    expect(environments.create).toHaveBeenCalledOnce();
    expect(environments.update).not.toHaveBeenCalled();
    expect(agents.create).toHaveBeenCalledOnce();
    expect(agents.update).not.toHaveBeenCalled();
  });

  it('updates an existing limited environment to unrestricted networking', async () => {
    const { client, environments } = setup();
    environments.retrieve.mockResolvedValueOnce({
      ...environment,
      config: { type: 'cloud', networking: { type: 'limited' } },
    });
    await provision(
      client,
      { ...options, agentId: 'agent', environmentId: 'env' },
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
