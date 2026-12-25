import { describe, expect, it, vi } from 'vitest';
import { MAX_FILE_BYTES, saveAttachments } from '../src/attachments';

const message = '100000000000000003';
const attachment = {
  id: '100000000000000007',
  filename: 'clip.mp4',
  size: MAX_FILE_BYTES + 1,
  url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4?ex=secret',
};
type Files = Parameters<typeof saveAttachments>[0];

const files = {
  mkdir: vi.fn<Files['mkdir']>(),
  writeFile: vi.fn<Files['writeFile']>(),
  readdir: vi.fn<Files['readdir']>(),
  rm: vi.fn<Files['rm']>(),
};

describe('large Discord attachments', () => {
  it('streams them into the sandbox and hides the URL', async () => {
    const toSandbox = vi.fn<NonNullable<Files['saveToSandbox']>>(
      async () => attachment.size,
    );

    const [saved] = await saveAttachments(
      { ...files, saveToSandbox: toSandbox },
      message,
      [attachment],
    );

    expect(saved?.path).toBe(
      `sandbox:/root/attachments/${message}/${attachment.id}-clip.mp4`,
    );
    expect(JSON.stringify(saved)).not.toContain('secret');
    expect(files.writeFile).not.toHaveBeenCalled();
  });
});
