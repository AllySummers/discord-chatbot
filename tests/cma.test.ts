import { afterEach, describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { createCmaClient } from '../src/cma';

const setup = () => {
  const create = vi.fn<() => Promise<{ id: string }>>(async () => ({
    id: 'session',
  }));
  const send = vi.fn<(session: string, input: unknown) => Promise<object>>(
    async () => ({}),
  );
  const upload = vi.fn<(input: { file: File }) => Promise<{ id: string }>>(
    async (_input) => ({ id: 'file-id' }),
  );
  const add = vi.fn<() => Promise<{ type: string; mount_path: string }>>(
    async () => ({
      type: 'file',
      mount_path: '/mnt/session/uploads/file-id',
    }),
  );
  const client = {
    files: { upload },
    beta: { sessions: { create, resources: { add }, events: { send } } },
  } as unknown as Anthropic;
  const cma = createCmaClient(client, {
    agentId: 'agent',
    environmentId: 'environment',
    memoryStoreId: 'shared-store',
    maxCostCents: 25,
  });
  return { cma, create, send, upload, add };
};

describe('managed-agent API boundary', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('creates a budgeted session and submits follow-ups to its server-provided ID', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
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
                current_time_utc: '2026-01-01T00:00:00.000Z',
                current_time_sydney:
                  'Thursday, 1 January 2026 at 11:00:00 am AEDT',
                message: 'follow-up',
              }),
            },
          ],
        },
      ],
    });
    vi.setSystemTime(new Date('2026-07-01T00:00:00Z'));
    await cma.sendMessage('server-session', 'user', 'another follow-up');
    const input = send.mock.calls[1]?.[1] as {
      events: Array<{ content: Array<{ text: string }> }>;
    };
    expect(JSON.parse(input.events[0]!.content[0]!.text)).toMatchObject({
      current_time_utc: '2026-07-01T00:00:00.000Z',
      current_time_sydney: 'Wednesday, 1 July 2026 at 10:00:00 am AEST',
    });
  });

  it('mounts original files and sends supported images as image blocks', async () => {
    const { cma, upload, add, send } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('abc')),
    );
    const attachments = [
      {
        id: '1',
        filename: 'image.png',
        content_type: 'image/png',
        size: 3,
        url: 'https://cdn.discordapp.com/attachments/1/2/image.png',
      },
      {
        id: '2',
        filename: 'data.bin',
        content_type: 'application/octet-stream',
        size: 3,
        url: 'https://cdn.discordapp.com/attachments/1/3/data.bin',
      },
      { id: '3', filename: 'bad', size: 3, url: 'https://example.com/bad' },
    ];
    const result = await cma.forwardAttachments('session', attachments);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), { redirect: 'error' });
    expect(upload).toHaveBeenCalledTimes(2);
    await expect(upload.mock.calls[0]?.[0].file.text()).resolves.toBe('abc');
    expect(add).toHaveBeenCalledTimes(2);
    expect(result.files).toEqual([
      { filename: 'image.png', path: '/mnt/session/uploads/file-id' },
      { filename: 'data.bin', path: '/mnt/session/uploads/file-id' },
      { filename: 'bad', error: expect.any(String) },
    ]);
    await cma.sendMessage('session', 'user', 'look', result.images);
    expect(send).toHaveBeenCalledWith(
      'session',
      expect.objectContaining({
        events: [
          expect.objectContaining({
            content: expect.arrayContaining([
              { type: 'image', source: { type: 'file', file_id: 'file-id' } },
            ]),
          }),
        ],
      }),
    );
  });

  it('reports the size limit only when an attachment exceeds it', async () => {
    const { cma, upload } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('failed', { status: 403 })),
    );
    const log = vi.spyOn(console, 'error').mockReturnValue();
    try {
      const result = await cma.forwardAttachments('session', [
        {
          id: '1',
          filename: 'small.txt',
          size: 116_000,
          url: 'https://cdn.discordapp.com/attachments/1/2/small.txt',
        },
        {
          id: '2',
          filename: 'large.txt',
          size: 20 * 1024 * 1024 + 1,
          url: 'https://cdn.discordapp.com/attachments/1/3/large.txt',
        },
      ]);
      expect(result.files).toEqual([
        { filename: 'small.txt', error: 'Attachment could not be forwarded.' },
        {
          filename: 'large.txt',
          error: 'Attachment exceeds the 20 MiB limit.',
        },
      ]);
      expect(log).toHaveBeenCalledWith('Attachment forwarding failed', {
        stage: 'download',
        error: 'Error',
        status: 403,
      });
      expect(upload).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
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
