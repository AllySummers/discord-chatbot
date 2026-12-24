import { afterEach, describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { downloadSessionOutputs } from '../src/discord-attachments';

const output = {
  id: 'file_output',
  filename: 'report.pdf',
  size_bytes: 3,
  downloadable: true,
  scope: { type: 'session', id: 'session' },
};
const page = (...data: object[]) => ({ data, next_page: null });
const setup = () => {
  const list = vi
    .fn<(params: unknown) => Promise<ReturnType<typeof page>>>()
    .mockResolvedValue(page(output));
  const download = vi
    .fn<(id: string) => Promise<Response>>()
    .mockImplementation(
      async () =>
        new Response(new Uint8Array([0, 255, 128]), {
          headers: { 'content-type': 'application/pdf' },
        }),
    );
  const client = {
    beta: { files: { list } },
    files: { download },
  } as unknown as Anthropic;
  return { client, list, download };
};

describe('CMA output attachments', () => {
  afterEach(() => vi.useRealTimers());

  it('downloads only the matching generated file in the channel session', async () => {
    const { client, list, download } = setup();
    list.mockResolvedValue(
      page(
        { ...output, id: 'foreign', scope: { type: 'session', id: 'other' } },
        { ...output, id: 'uploaded', downloadable: false },
        output,
      ),
    );
    const files = await downloadSessionOutputs(
      client,
      'session',
      ['report.pdf'],
      100,
    );
    expect(list).toHaveBeenCalledExactlyOnceWith({
      scope_id: 'session',
      betas: ['managed-agents-2026-04-01'],
      limit: 1000,
    });
    expect(download).toHaveBeenCalledExactlyOnceWith('file_output');
    const file = files.get('report.pdf')!;
    expect(file.type).toBe('application/pdf');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(
      new Uint8Array([0, 255, 128]),
    );
  });

  it('waits for a newly generated file to become available', async () => {
    vi.useFakeTimers();
    const { client, list, download } = setup();
    list.mockResolvedValueOnce(page());
    const pending = downloadSessionOutputs(
      client,
      'session',
      ['report.pdf'],
      100,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBeInstanceOf(Map);
    expect(list).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledOnce();
  });

  it('never downloads a file from another session or a non-downloadable upload', async () => {
    vi.useFakeTimers();
    const { client, list, download } = setup();
    list.mockResolvedValue(
      page(
        { ...output, scope: { type: 'session', id: 'other' } },
        { ...output, downloadable: false },
        { ...output, scope: undefined },
      ),
    );
    await Promise.all([
      expect(
        downloadSessionOutputs(client, 'session', ['report.pdf'], 100),
      ).rejects.toThrow('not available yet'),
      vi.advanceTimersByTimeAsync(7000),
    ]);
    expect(list).toHaveBeenCalledTimes(4);
    expect(download).not.toHaveBeenCalled();
  });

  it('rejects ambiguous filenames and excessive total size before downloading', async () => {
    const { client, list, download } = setup();
    list.mockResolvedValueOnce(page(output, { ...output, id: 'different' }));
    await expect(
      downloadSessionOutputs(client, 'session', ['report.pdf'], 100),
    ).rejects.toThrow('Multiple outputs');
    list.mockResolvedValueOnce(
      page(output, { ...output, filename: 'second.pdf', id: 'second' }),
    );
    await expect(
      downloadSessionOutputs(
        client,
        'session',
        ['report.pdf', 'second.pdf'],
        5,
      ),
    ).rejects.toThrow('8 MiB');
    expect(download).not.toHaveBeenCalled();
  });

  it('rejects downloads with mismatched sizes', async () => {
    const { client, download } = setup();
    download.mockResolvedValueOnce(new Response('bad size'));
    await expect(
      downloadSessionOutputs(client, 'session', ['report.pdf'], 100),
    ).rejects.toThrow('size mismatch');
  });
});
