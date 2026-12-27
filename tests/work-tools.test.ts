import { describe, expect, it, vi } from 'vitest';
import { MAX_FILE_BYTES } from '../src/attachments';
import type { Env } from '../src/env';
import { workTools } from '../src/work-tools';

const options = { toolCallId: 'test-call', messages: [], context: {} };
const bytes = new TextEncoder().encode('quack');

const setUp = (size = bytes.byteLength) => {
  const fs = {
    stat: vi.fn<() => Promise<unknown>>().mockResolvedValue({ size }),
    readFile: vi
      .fn<() => Promise<unknown>>()
      .mockImplementation(async () => new Response(bytes).body),
    mkdir: vi.fn<() => Promise<void>>(),
    writeFile: vi.fn<() => Promise<void>>(),
  };
  const sandbox = {
    run: vi.fn<() => Promise<unknown>>(),
    readFile: vi.fn<() => Promise<unknown>>().mockResolvedValue(bytes.buffer),
    writeFile: vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ isNew: true }),
  };
  const tools = workTools(
    { AI: {} } as Env,
    fs as unknown as Parameters<typeof workTools>[1],
    sandbox as unknown as Parameters<typeof workTools>[2],
  );
  const copy = async (from: string, to: string) =>
    tools.sandbox_copy.execute!({ from, to }, options);
  return { fs, sandbox, copy };
};

describe('sandbox_copy', () => {
  it('copies a workspace file into the sandbox', async () => {
    const { copy, sandbox } = setUp();
    await expect(
      copy('/workspace/a.txt', 'sandbox:/root/a.txt'),
    ).resolves.toStrictEqual({ bytes: 5, isNew: true });
    expect(sandbox.writeFile).toHaveBeenCalledWith('/root/a.txt', bytes.buffer);
  });

  it('copies a sandbox file into a workspace folder that may not exist', async () => {
    const { copy, fs, sandbox } = setUp();
    await expect(
      copy('sandbox:/root/a.txt', '/workspace/new/a.txt'),
    ).resolves.toStrictEqual({ bytes: 5 });
    expect(sandbox.readFile).toHaveBeenCalledWith('/root/a.txt');
    expect(fs.mkdir).toHaveBeenCalledWith('/workspace/new', {
      recursive: true,
    });
    expect(fs.writeFile).toHaveBeenCalledWith('/workspace/new/a.txt', bytes);
  });

  it('refuses a path without a known prefix, and a file over the limit', async () => {
    await expect(
      setUp().copy('/root/a.txt', '/workspace/a.txt'),
    ).rejects.toThrow('Start /root/a.txt with');
    const { copy, fs } = setUp(MAX_FILE_BYTES + 1);
    await expect(
      copy('/workspace/big.bin', 'sandbox:/root/big.bin'),
    ).rejects.toThrow('larger than the 20 MiB limit');
    expect(fs.readFile).not.toHaveBeenCalled();
  });
});
