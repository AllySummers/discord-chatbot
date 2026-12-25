import { describe, expect, it, vi } from 'vitest';
import { gitFetch } from '../src/git-fetch';

const LIMIT = 16 * 1024 * 1024;

const download = async (bytes: number) => {
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const response = await gitFetch('https://example.com/repo.git');
  return response.arrayBuffer();
};

describe(gitFetch, () => {
  it('passes on a download at the limit', async () => {
    expect((await download(LIMIT)).byteLength).toBe(LIMIT);
  });

  it('stops a download over the limit', async () => {
    await expect(download(LIMIT + 1)).rejects.toThrow('16 MiB');
  });
});
