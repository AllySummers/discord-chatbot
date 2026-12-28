import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/conversation';
import type { Env } from '../src/env';
import type { ChannelMessage } from '../src/policy';

const guild = '100000000000000001';
const channel = '100000000000000004';

const submitMessages = vi.fn<() => Promise<{ createdAt: number }>>();

const nothing = vi.fn<() => Promise<void>>();

// These packages only load inside the Workers runtime.
vi.mock(
  import('@cloudflare/think'),
  () =>
    ({
      Think: class {
        public name = `${guild}:${channel}`;
        public submitMessages = submitMessages;
        public listSubmissions = vi.fn<() => Promise<[]>>(async () => []);
        public inspectSubmission = nothing;
        constructor(
          protected ctx: DurableObjectState,
          protected env: Env,
        ) {}
      },
    }) as never,
);
vi.mock(import('agents/sessions'), () => ({}) as never);
vi.mock(import('agents/webfetch/ai-sdk'), () => ({}) as never);
vi.mock(import('agents/websearch/ai-sdk'), () => ({}) as never);
vi.mock(
  import('../src/workspace'),
  () => ({ createWorkspace: () => ({ fs: {} }) }) as never,
);
vi.mock(
  import('../src/attachments'),
  () => ({ pruneAttachments: async () => nothing() }) as never,
);

/** Sends one message to a new conversation. */
const receive = async (ambient: string, explicit: boolean) => {
  const rows = { toArray: () => [], one: () => ({ recent: 0, daily: 0 }) };
  const conversation = new Conversation(
    {
      storage: { sql: { exec: () => rows }, kv: new Map() },
      blockConcurrencyWhile: (run: () => unknown) => run(),
    } as unknown as DurableObjectState,
    {
      DISCORD_BOT_TOKEN: 'test',
      DISCORD_GUILD_IDS: guild,
      DISCORD_AMBIENT: ambient,
    } as Env,
  );
  await conversation.receiveGatewayMessage({
    id: '100000000000000003',
    guildId: guild,
    channelId: channel,
    author: { id: '100000000000000005', name: 'someone' },
    text: 'hello',
    timestamp: '2026-01-01T00:00:00Z',
    mentions: [],
    reply: null,
    explicit,
  } as ChannelMessage);
};

describe('DISCORD_AMBIENT', () => {
  beforeEach(() => {
    vi.stubGlobal('scheduler', { wait: nothing });
    submitMessages.mockResolvedValue({ createdAt: 0 });
  });

  afterEach(() => {
    submitMessages.mockReset();
    vi.unstubAllGlobals();
  });

  it.each([
    { ambient: 'true', explicit: false, turns: 1 },
    { ambient: 'false', explicit: false, turns: 0 },
    { ambient: 'false', explicit: true, turns: 1 },
  ])(
    'starts $turns turns when ambient is $ambient and explicit is $explicit',
    async ({ ambient, explicit, turns }) => {
      await receive(ambient, explicit);
      expect(submitMessages).toHaveBeenCalledTimes(turns);
    },
  );
});
