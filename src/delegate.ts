import { getWorkspace } from '@cloudflare/computer';
import { Think, type ThinkWorkspace } from '@cloudflare/think';
import { getAgentByName } from 'agents';
import { isToolUIPart } from 'ai';
import * as z from 'zod';
// oxlint-disable-next-line import/extensions -- Vite raw asset
import prompt from '../prompts/delegate.md?raw';
import type { Env } from './env';
import {
  generationOptions,
  loadModel,
  modelFor,
  MODELS,
  saveModel,
} from './model';
import { workTools } from './work-tools';

export const delegateInput = z.strictObject({
  model: z
    .enum(MODELS)
    .describe(
      'The model to use, whatever yours is. Use the one a person asks for. Otherwise, claude-opus-5-6 suits hard or long work, claude-sonnet-5-6 or openai/gpt-6.2-sol everyday work, and claude-haiku-5-5 or openai/gpt-6-luna simple work.',
    ),
  task: z
    .string()
    .min(1)
    .max(20_000)
    .describe(
      'Everything it needs: the goal, relevant facts and messages, file paths, limits, and what to report back.',
    ),
});

/**
 * Does one task for a conversation on the model it chose, then reports back. It
 * has its own history, but works on the conversation's files and sandbox. It
 * can't use Discord or delegate further.
 */
export class Delegate extends Think<Env> {
  public override storeMessages = false;
  public override storeTools = false;
  public override sendReasoning = false;
  public override maxSteps = 40;
  public override workspace: ThinkWorkspace = getWorkspace(() =>
    getAgentByName(this.env.CONVERSATIONS, this.conversation),
  );

  public override async onStart() {
    // Think leaves out the `exec` tool unless it has the loaded workspace.
    this.workspace = await this.workspace;
  }

  private get conversation() {
    const parent = this.parentPath.at(-1);
    if (!parent) {
      throw new Error('A delegate only works for a conversation.');
    }
    return parent.name;
  }

  // Each task gets a new delegate, so its model is saved like a conversation's.
  public override formatAgentToolInput(input: unknown) {
    const { model, task } = delegateInput.parse(input);
    saveModel(this.ctx.storage.kv, model);
    return super.formatAgentToolInput(task);
  }

  public override getModel() {
    return modelFor(this.env, loadModel(this.ctx.storage.kv));
  }

  // oxlint-disable-next-line eslint/class-methods-use-this -- Think calls it.
  public override getSystemPrompt() {
    return prompt;
  }

  public override beforeTurn() {
    const id = loadModel(this.ctx.storage.kv);
    // Reports and whole files can be long. Thinking counts too.
    return { ...generationOptions(id, 'reply'), maxOutputTokens: 32_000 };
  }

  /** What it said after its last tool call: nothing, if it ran out of steps. */
  public override getAgentToolSummary() {
    const parts = this.messages.at(-1)?.parts ?? [];
    return parts
      .slice(parts.findLastIndex((part) => isToolUIPart(part)) + 1)
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
  }

  public override getTools() {
    return workTools(
      this.env,
      this.workspace.fs,
      this.env.SANDBOXES.getByName(this.conversation),
    );
  }
}
