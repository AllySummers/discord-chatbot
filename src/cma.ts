import type Anthropic from '@anthropic-ai/sdk';

export interface CmaSettings {
  agentId: string;
  environmentId: string;
  /** Maximum session spend in USD cents, expressed as an integer. */
  maxCostCents: number;
  workspaceId?: string;
}

const userEvent = (userId: string, text: string) => {
  if (!userId || !text.trim() || text.length > 8000)
    {throw new Error('Invalid message input');}
  return {
    type: 'user.message' as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ discord_user_id: userId, message: text }),
      },
    ],
  };
};

/**
 * Only server-owned conversation mappings may supply a session ID to this
 * boundary.
 */
export const createCmaClient = (client: Anthropic, settings: CmaSettings) => {
  if (
    !settings.agentId ||
    !settings.environmentId ||
    !Number.isSafeInteger(settings.maxCostCents) ||
    settings.maxCostCents < 1
  ) {
    throw new Error('Invalid managed-agent configuration');
  }
  const workspace = settings.workspaceId
    ? { workspace_id: settings.workspaceId }
    : {};
  return {
    createSession: async () =>
      client.beta.sessions.create({
        agent: settings.agentId,
        environment_id: settings.environmentId,
        budget: {
          type: 'limit',
          max_list_cost: {
            amount: String(settings.maxCostCents),
            currency: 'USD',
          },
        },
        ...workspace,
      }),
    sendMessage: async (sessionId: string, userId: string, text: string) => {
      if (!sessionId) {throw new Error('Missing managed-agent session');}
      return client.beta.sessions.events.send(sessionId, {
        events: [userEvent(userId, text)],
        ...workspace,
      });
    },
  };
};
