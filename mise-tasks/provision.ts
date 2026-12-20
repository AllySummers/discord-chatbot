#!/usr/bin/env -S node --env-file=.env.deploy
//MISE description = "Create or update the dedicated managed agent and environment"
//MISE env.ANTHROPIC_MODEL = { required = true }
//MISE env.POC_WORKER_NAME = { required = true }

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { discordTools } from '../src/discord-tools.ts';

const configPath = '.env.config';
const saveId = (key: string, value: string) => {
  const current = readFileSync(configPath, 'utf8');
  const entry = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  writeFileSync(
    configPath,
    pattern.test(current)
      ? current.replace(pattern, entry)
      : `${current.trimEnd()}\n${entry}\n`,
    { mode: 0o600 },
  );
};

const builtins = {
  type: 'agent_toolset_20260401',
  default_config: { enabled: true },
  configs: [
    {
      name: 'bash',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'edit',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'glob',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'grep',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'read',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'write',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'web_search',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
    {
      name: 'web_fetch',
      enabled: true,
      permission_policy: { type: 'always_allow' },
    },
  ],
} satisfies Anthropic.Beta.Agents.BetaManagedAgentsAgentToolset20260401Params;

export const agentTools: NonNullable<
  Anthropic.Beta.Agents.AgentCreateParams['tools']
> = [builtins, ...discordTools];

export const provision = async (
  client: Anthropic,
  options: {
    agentId?: string;
    environmentId?: string;
    memoryStoreId?: string;
    model: string;
    prompt: string;
    name: string;
  },
  save: (key: string, value: string) => void,
) => {
  const tools = agentTools;
  let { environmentId } = options;
  if (environmentId) {
    const environment = await client.beta.environments.retrieve(environmentId);
    const { config } = environment;
    if (config.type !== 'cloud') {
      throw new Error('Existing environment is not a cloud environment');
    }
    if (config.networking.type !== 'unrestricted') {
      await client.beta.environments.update(environmentId, {
        config: { type: 'cloud', networking: { type: 'unrestricted' } },
        metadata: {
          ai_assisted:
            'AI-assisted — Tool: Codex; model: OpenAI/GPT-6; version: unavailable.',
        },
      });
    }
  } else {
    const environment = await client.beta.environments.create({
      name: `${options.name} test environment`,
      description:
        'AI-assisted — Tool: Codex; model: OpenAI/GPT-6; version: unavailable.',
      config: { type: 'cloud', networking: { type: 'unrestricted' } },
    });
    environmentId = environment.id;
    save('CMA_ENVIRONMENT_ID', environmentId);
  }
  let { memoryStoreId } = options;
  if (memoryStoreId) {
    await client.beta.memoryStores.retrieve(memoryStoreId);
  } else {
    const memoryStore = await client.beta.memoryStores.create({
      name: `${options.name} shared memory`,
      description:
        'Explicitly requested, non-sensitive notes shared by users of this Discord guild.',
      betas: ['agent-memory-2026-07-22'],
    });
    memoryStoreId = memoryStore.id;
    save('CMA_MEMORY_STORE_ID', memoryStoreId);
  }
  let { agentId } = options;
  if (agentId) {
    const agent = await client.beta.agents.retrieve(agentId);
    const toolset = agent.tools.find(
      (entry) => entry.type === 'agent_toolset_20260401',
    );
    const safeTools =
      agent.tools.length === 1 + discordTools.length &&
      toolset?.default_config.enabled === builtins.default_config.enabled &&
      toolset.configs.length === builtins.configs.length &&
      builtins.configs.every(({ name }) =>
        toolset.configs.some(
          (entry) =>
            entry.name === name &&
            entry.enabled &&
            entry.permission_policy.type === 'always_allow' &&
            (!(entry.name === 'web_search' || entry.name === 'web_fetch') ||
              (!entry.allowed_domains?.length &&
                !entry.blocked_domains?.length)),
        ),
      ) &&
      discordTools.every((expected) =>
        agent.tools.some(
          (entry) =>
            entry.type === 'custom' &&
            entry.name === expected.name &&
            entry.description === expected.description &&
            entry.permission_policy?.type === 'always_allow' &&
            isDeepStrictEqual(entry.input_schema, expected.input_schema),
        ),
      );
    if (
      agent.system !== options.prompt ||
      agent.model.id !== options.model ||
      !safeTools ||
      agent.mcp_servers.length ||
      agent.skills.length ||
      agent.multiagent
    ) {
      await client.beta.agents.update(agentId, {
        model: options.model,
        system: options.prompt,
        tools,
        mcp_servers: [],
        skills: [],
        multiagent: null,
      });
    }
  } else {
    const agent = await client.beta.agents.create({
      name: `${options.name} test agent`,
      description: 'AI agent for duckpond',
      model: options.model,
      system: options.prompt,
      tools,
    });
    agentId = agent.id;
    save('CMA_AGENT_ID', agentId);
  }
  return { agentId, environmentId, memoryStoreId };
};

const main = async () => {
  if (
    !process.env.ANTHROPIC_API_KEY ||
    !process.env.ANTHROPIC_MODEL ||
    !process.env.POC_WORKER_NAME
  ) {
    throw new Error('Missing provisioning configuration');
  }
  const client = new Anthropic();
  const result = await provision(
    client,
    {
      agentId: process.env.CMA_AGENT_ID || undefined,
      environmentId: process.env.CMA_ENVIRONMENT_ID || undefined,
      memoryStoreId: process.env.CMA_MEMORY_STORE_ID || undefined,
      model: process.env.ANTHROPIC_MODEL,
      prompt: readFileSync('prompts/agent.md', 'utf8'),
      name: process.env.POC_WORKER_NAME,
    },
    saveId,
  );
  const agent = await client.beta.agents.retrieve(result.agentId);
  saveId('CMA_AGENT_REVISION', String(agent.version));
  console.log(
    `Managed agent, environment, and shared memory store ready: ${result.agentId}, ${result.environmentId}, ${result.memoryStoreId}`,
  );
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error(
      'Managed-agent provisioning failed; check configuration and account access.',
    );
    process.exitCode = 1;
  });
}
