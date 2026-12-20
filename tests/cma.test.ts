import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { createCmaClient } from '../src/cma';

const setup = () => {
  const create = vi.fn<() => Promise<{ id: string }>>(async () => ({
    id: 'session',
  }));
  const send = vi.fn<() => Promise<object>>(async () => ({}));
  const client = {
    beta: { sessions: { create, events: { send } } },
  } as unknown as Anthropic;
  const cma = createCmaClient(client, {
    agentId: 'agent',
    environmentId: 'environment',
    memoryStoreId: 'shared-store',
    maxCostCents: 25,
  });
  return { cma, create, send };
};

describe('managed-agent API boundary', () => {
  it('creates a budgeted session and submits follow-ups to its server-provided ID', async () => {
    const { cma, create, send } = setup();
    await cma.createSession();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'agent',
        environment_id: 'environment',
        resources: [
          expect.objectContaining({
            type: 'memory_store',
            memory_store_id: 'shared-store',
            access: 'read_write',
          }),
        ],
        budget: {
          type: 'limit',
          max_list_cost: { amount: '25', currency: 'USD' },
        },
      }),
    );
    await cma.sendMessage('server-session', 'user', 'follow-up');
    expect(send).toHaveBeenCalledWith('server-session', {
      events: [
        {
          type: 'user.message',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                discord_user_id: 'user',
                message: 'follow-up',
              }),
            },
          ],
        },
      ],
    });
  });

  it('rejects unbudgeted sessions and invalid input before calling the API', async () => {
    const { cma, create, send } = setup();
    expect(() =>
      createCmaClient({} as Anthropic, {
        agentId: 'agent',
        environmentId: 'env',
        memoryStoreId: 'shared-store',
        maxCostCents: 0,
      }),
    ).toThrow('Invalid managed-agent configuration');
    expect(() =>
      createCmaClient({} as Anthropic, {
        agentId: 'agent',
        environmentId: 'env',
        memoryStoreId: '',
        maxCostCents: 25,
      }),
    ).toThrow('Invalid managed-agent configuration');
    await expect(cma.sendMessage('session', '', 'hello')).rejects.toThrow(
      'Invalid message input',
    );
    await expect(cma.sendMessage('', 'user', 'hello')).rejects.toThrow(
      'Missing managed-agent session',
    );
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
