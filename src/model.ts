import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAI } from 'agents/models/ai-sdk';
import type { LanguageModel } from 'ai';
import type { Env } from './env';

/** Models a conversation can use. Add an ID here to offer another. */
export const MODELS = [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'openai/gpt-6.3-astra',
  'openai/gpt-6.2-sol',
  'openai/gpt-6.1-terra',
  'openai/gpt-6-luna',
  'google/gemini-4-argon',
  'google/gemini-4-carbon',
  'google/gemini-4-hydrogen',
  'google/gemini-4-neon',
  'google/gemini-3.8-flash',
  'google/gemini-3.5-flash-lite',
] as const;

export type ModelId = (typeof MODELS)[number];

export const DEFAULT_MODEL: ModelId = 'claude-opus-5-6';

const STORAGE_KEY = 'conversation:model';

const isModelId = (id: unknown): id is ModelId =>
  (MODELS as ReadonlyArray<unknown>).includes(id);

/** The saved choice, or the default if there is none or it was withdrawn. */
export const loadModel = (kv: SyncKvStorage): ModelId => {
  const saved = kv.get(STORAGE_KEY);
  return isModelId(saved) ? saved : DEFAULT_MODEL;
};

/** Saves a choice. Omit the ID to follow the default again. */
export const saveModel = (kv: SyncKvStorage, id?: string) => {
  if (id === undefined) {
    kv.delete(STORAGE_KEY);
    return;
  }
  if (!isModelId(id)) {
    throw new Error('Unknown model.');
  }
  kv.put(STORAGE_KEY, id);
};

/** Each provider reads only its own entry in `providerOptions`. */
export const generationOptions = (
  id: ModelId,
  purpose: 'reply' | 'summary',
) => ({
  // Thinking counts against this limit as well as the visible answer.
  maxOutputTokens: 8192,
  providerOptions: {
    anthropic: {
      effort: purpose === 'reply' ? 'medium' : 'low',
      // A summary is a one-off prompt, so caching it would only add cost.
      ...(purpose === 'reply' && { cacheControl: { type: 'ephemeral' } }),
      // Haiku has no server-side fallback for refused requests.
      ...(id !== 'claude-haiku-5-5' && { fallbacks: 'default' }),
    },
    // Every request carries its own history, so OpenAI need not keep a copy.
    openai: { store: false },
  },
});

export const modelConfigured = (env: Env): boolean =>
  env.OPENAI_BASE_URL ? !!env.MODEL_API_KEY : !!env.AI;

export const modelFor = (env: Env, id: ModelId): LanguageModel => {
  if (!modelConfigured(env)) {
    throw new Error('Invalid model configuration.');
  }
  if (env.OPENAI_BASE_URL) {
    return createOpenAICompatible({
      name: 'configured',
      baseURL: env.OPENAI_BASE_URL,
      apiKey: env.MODEL_API_KEY,
    }).chatModel(id);
  }
  const ai = createAI({
    binding: env.AI,
    gateway: { collectLog: false, skipCache: true },
  });
  // AI Gateway supplies the real credential: your stored key, or Cloudflare
  // credits. This placeholder is removed before the request leaves the Worker.
  const apiKey = 'cloudflare';
  if (id.startsWith('claude-')) {
    return ai(createAnthropic({ apiKey })(id));
  }
  if (id.startsWith('openai/')) {
    // Tool calls on the newest OpenAI models need the Responses API, which
    // Cloudflare's by-name route does not use.
    const name = id.slice('openai/'.length);
    return ai(createOpenAI({ apiKey }).responses(name));
  }
  // By name, the Agents SDK carries Gemini's thought signatures between steps.
  return ai.languageModel(id);
};
