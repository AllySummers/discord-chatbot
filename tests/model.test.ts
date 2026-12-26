import { describe, expect, it, vi } from 'vitest';
import { generateText, stepCountIs, tool } from 'ai';
import * as z from 'zod';
import type { Env } from '../src/env';
import {
  DEFAULT_MODEL,
  generationOptions,
  loadModel,
  modelFor,
  MODELS,
  saveModel,
} from '../src/model';

const memoryKv = () => {
  const values = new Map<string, unknown>();
  return {
    get: (key: string) => values.get(key),
    put: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  } as unknown as SyncKvStorage;
};

describe('model choice', () => {
  it('uses the default until a listed model is saved, and can return to it', () => {
    const kv = memoryKv();
    const other = MODELS.find((id) => id !== DEFAULT_MODEL)!;
    expect(loadModel(kv)).toBe(DEFAULT_MODEL);
    saveModel(kv, other);
    expect(() => saveModel(kv, 'claude-unlisted')).toThrow('Unknown model.');
    expect(loadModel(kv)).toBe(other);
    saveModel(kv);
    expect(loadModel(kv)).toBe(DEFAULT_MODEL);
    kv.put('conversation:model', 'claude-withdrawn');
    expect(loadModel(kv)).toBe(DEFAULT_MODEL);
  });
});

describe('model routing', () => {
  it('sends Claude through AI Gateway without a key of its own', async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        Response.json({
          type: 'message',
          id: 'msg_1',
          model: 'claude-opus-5-6',
          content: [{ type: 'text', text: 'hi' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
    );
    const env = { AI: { fetch } } as unknown as Env;

    const result = await generateText({
      ...generationOptions('claude-opus-5-6', 'reply'),
      model: modelFor(env, 'claude-opus-5-6'),
      prompt: 'hello',
    });

    expect(result.text).toBe('hi');
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toMatch(/\/gateways\/default\/anthropic\/v1\/messages$/);
    const headers = new Headers(init.headers);
    expect(headers.has('x-api-key')).toBe(false);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.get('cf-aig-skip-cache')).toBe('true');
    expect(headers.get('cf-aig-collect-log')).toBe('true');
    expect(headers.get('cf-aig-collect-log-payload')).toBe('false');
    expect(JSON.parse(await new Response(init.body).text())).toMatchObject({
      model: 'claude-opus-5-6',
      max_tokens: 8192,
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      fallbacks: 'default',
      // Lets compacted history through instead of failing the request.
      thinking: {
        type: 'adaptive',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      },
    });
  });

  const lookup = {
    lookup: tool({ inputSchema: z.object({}), execute: async () => 'found' }),
  };

  it('uses the Responses API for OpenAI and replays its reasoning', async () => {
    const replies = [
      [
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [],
          encrypted_content: 'sealed',
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'lookup',
          arguments: '{}',
        },
      ],
      [
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hi', annotations: [] }],
        },
      ],
    ];
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        Response.json({
          id: 'resp_1',
          created_at: 0,
          model: 'gpt-6.2-sol',
          output: replies.shift(),
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
    );
    const env = { AI: { fetch } } as unknown as Env;

    const result = await generateText({
      ...generationOptions('openai/gpt-6.2-sol', 'reply'),
      model: modelFor(env, 'openai/gpt-6.2-sol'),
      prompt: 'hello',
      tools: lookup,
      stopWhen: stepCountIs(2),
    });

    expect(result.text).toBe('hi');
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toMatch(/\/gateways\/default\/openai\/v1\/responses$/);
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    const body = JSON.parse(await new Response(init.body).text());
    expect(body).toMatchObject({ model: 'gpt-6.2-sol', store: false });
    expect(body.input).toContainEqual(
      expect.objectContaining({
        type: 'reasoning',
        encrypted_content: 'sealed',
      }),
    );
  });

  it('calls Gemini by name and returns its thought signature', async () => {
    const signature = { google: { thought_signature: 'signed' } };
    const replies = [
      {
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
            extra_content: signature,
          },
        ],
      },
      { content: 'hi' },
    ];
    const run = vi.fn<
      (
        model: string,
        input: { messages: unknown[] },
        options: unknown,
      ) => Promise<Response>
    >(async () =>
      Response.json({
        choices: [{ message: replies.shift(), finish_reason: 'stop' }],
      }),
    );
    const env = { AI: { run } } as unknown as Env;

    await generateText({
      ...generationOptions('google/gemini-4-argon', 'reply'),
      model: modelFor(env, 'google/gemini-4-argon'),
      prompt: 'hello',
      tools: lookup,
      stopWhen: stepCountIs(2),
    });

    const [model, input, options] = run.mock.calls[1]!;
    expect(model).toBe('google/gemini-4-argon');
    expect(options).toMatchObject({ gateway: { id: 'default' } });
    expect(input.messages).toContainEqual(
      expect.objectContaining({
        tool_calls: [expect.objectContaining({ extra_content: signature })],
      }),
    );
  });
});
