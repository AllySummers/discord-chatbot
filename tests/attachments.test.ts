import { afterEach, describe, expect, it, vi } from 'vitest';
import { pruneAttachments, saveAttachments } from '../src/attachments';

const message = '100000000000000003';
const attachment = {
  id: '100000000000000007',
  filename: 'notes.txt',
  size: 5,
  url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt?ex=secret',
};

type Files = Parameters<typeof pruneAttachments>[0];

const workspace = (folders: string[] = []) => ({
  mkdir: vi.fn<Files['mkdir']>().mockResolvedValue(),
  writeFile: vi.fn<Files['writeFile']>().mockResolvedValue(),
  readdir: vi
    .fn<Files['readdir']>()
    .mockResolvedValue(folders.map((name) => ({ name }) as never)),
  rm: vi.fn<Files['rm']>().mockResolvedValue(),
});

const serve = (body: string) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const silenceWarnings = () =>
  vi.spyOn(console, 'warn').mockReturnValue(undefined);

describe('Discord attachments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('saves a file and reports its path without the URL', async () => {
    const files = workspace();
    serve('hello');
    const path = `/workspace/attachments/${message}/${attachment.id}-notes.txt`;

    const saved = await saveAttachments(files, message, [attachment]);

    expect(saved).toEqual([
      { id: attachment.id, filename: 'notes.txt', size: 5, path },
    ]);
    expect(files.writeFile).toHaveBeenCalledWith(
      path,
      new TextEncoder().encode('hello'),
    );
  });

  it('keeps a hostile filename inside the message folder', async () => {
    serve('hello');
    const [saved] = await saveAttachments(workspace(), message, [
      { ...attachment, filename: '../../évil name.txt' },
    ]);
    expect(saved?.path).toBe(
      `/workspace/attachments/${message}/${attachment.id}-.._.._évil_name.txt`,
    );
  });

  it('fetches nothing from other hosts or for oversized files', async () => {
    silenceWarnings();
    const files = workspace();
    const fetch = serve('hello');

    const saved = await saveAttachments(files, message, [
      { ...attachment, url: 'https://example.com/notes.txt' },
      { ...attachment, url: 'http://cdn.discordapp.com/notes.txt' },
      { ...attachment, size: 20 * 1024 * 1024 + 1 },
    ]);

    expect(saved.map(({ error }) => error)).toEqual([
      'Could not be downloaded.',
      'Could not be downloaded.',
      'Larger than the 20 MiB limit.',
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(files.writeFile).not.toHaveBeenCalled();
    expect(JSON.stringify(saved)).not.toContain('https://');
  });

  it.each(['hi', 'longer than listed'])(
    'saves all of "%s" when Discord lists the wrong size',
    async (body) => {
      const files = workspace();
      serve(body);

      const [saved] = await saveAttachments(files, message, [attachment]);

      expect(saved).toMatchObject({ size: body.length });
      expect(saved).not.toHaveProperty('error');
      expect(files.writeFile).toHaveBeenCalledWith(
        saved?.path,
        new TextEncoder().encode(body),
      );
    },
  );

  it('stops a download that passes the limit despite a small listed size', async () => {
    silenceWarnings();
    const files = workspace();
    const cancel = vi.fn<() => void>();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
      },
      cancel,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(new Response(stream)),
    );

    const [saved] = await saveAttachments(files, message, [attachment]);

    expect(saved?.error).toBe('Larger than the 20 MiB limit.');
    expect(cancel).toHaveBeenCalledOnce();
    expect(files.writeFile).not.toHaveBeenCalled();
  });

  it('removes only upload folders older than a week', async () => {
    const epoch = 1_420_070_400_000;
    const now = Date.parse('2026-12-25T00:00:00Z');
    const snowflakeAt = (time: number) =>
      String(BigInt(time - epoch) * 4_194_304n);
    const old = snowflakeAt(now - 8 * 86_400_000);
    const files = workspace([
      old,
      snowflakeAt(now - 6 * 86_400_000),
      'evicted',
    ]);

    await pruneAttachments(files, now);

    expect(files.rm.mock.calls).toEqual([
      [`/workspace/attachments/${old}`, { recursive: true, force: true }],
    ]);
  });
});
