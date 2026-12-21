import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAI } from 'agents/models/ai-sdk';
import type { LanguageModel } from 'ai';
import type { Env } from './env';

export const modelConfigured = (env: Env): boolean => {
  if (!env.MODEL_ID?.trim()) {
    return false;
  }
  if (!env.OPENAI_BASE_URL) {
    return !!env.AI && env.MODEL_ID.startsWith('@cf/');
  }
  return !!env.MODEL_API_KEY;
};

export const modelFor = (env: Env): LanguageModel => {
  if (!modelConfigured(env)) {
    throw new Error('Invalid model configuration.');
  }
  if (env.OPENAI_BASE_URL) {
    return createOpenAICompatible({
      name: 'configured',
      baseURL: env.OPENAI_BASE_URL,
      apiKey: env.MODEL_API_KEY,
    }).chatModel(env.MODEL_ID);
  }
  return createAI({
    binding: env.AI,
    gateway: { collectLog: false, skipCache: true },
  }).languageModel(env.MODEL_ID);
};
