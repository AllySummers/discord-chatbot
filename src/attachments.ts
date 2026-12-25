/* oxlint-disable eslint/no-await-in-loop -- Download one file at a time to bound Worker memory. */
import type { Workspace } from '@cloudflare/computer';
import { snowflake, type Attachment } from './policy';

const ROOT = '/workspace/attachments';
/** Discord's default limit for one file. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const RETENTION_MS = 7 * 86_400_000;
const DISCORD_EPOCH = 1_420_070_400_000;

type Files = Pick<Workspace['fs'], 'mkdir' | 'writeFile' | 'readdir' | 'rm'>;

class TooLargeError extends Error {
  public override name = 'TooLargeError';
}

/** Reads a response, or returns undefined once it passes `maxBytes`. */
export const readUpTo = async (response: Response, maxBytes: number) => {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > maxBytes) {
      return;
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const download = async ({ url, size }: Attachment) => {
  if (size > MAX_FILE_BYTES) {
    throw new TooLargeError();
  }
  const source = new URL(url ?? '');
  if (
    source.origin !== 'https://cdn.discordapp.com' ||
    source.username ||
    source.password
  ) {
    throw new Error('Not a Discord attachment URL.');
  }
  const response = await fetch(source, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) {
    throw new Error('Download failed.');
  }
  // Count the bytes received: the size Discord lists can be wrong.
  const bytes = await readUpTo(response, MAX_FILE_BYTES);
  if (!bytes) {
    throw new TooLargeError();
  }
  return bytes;
};

// The name becomes part of a path, so keep only characters that cannot leave it.
const safeName = (name: string) =>
  [...name.replaceAll(/[^\p{L}\p{N}._-]+/gu, '_')].slice(-60).join('');

/**
 * Copies Discord attachments into the workspace. The result is safe to show the
 * model: it has a path or an error for each file, and never its tokenised URL.
 */
export const saveAttachments = async (
  files: Files,
  messageId: string,
  attachments: Attachment[],
) => {
  const saved: Array<Omit<Attachment, 'url'>> = [];
  for (const attachment of attachments) {
    const { url: _url, ...details } = attachment;
    try {
      if (!snowflake(messageId) || !snowflake(attachment.id)) {
        throw new Error('Invalid attachment ID.');
      }
      const bytes = await download(attachment);
      const directory = `${ROOT}/${messageId}`;
      const path = `${directory}/${attachment.id}-${safeName(attachment.filename)}`;
      await files.mkdir(directory, { recursive: true });
      await files.writeFile(path, bytes);
      saved.push({ ...details, size: bytes.byteLength, path });
    } catch (error) {
      // Errors can quote the URL, so log only the kind.
      console.warn('discord: attachment not saved', {
        error: error instanceof Error ? error.name : 'UnknownError',
      });
      saved.push({
        ...details,
        error:
          error instanceof TooLargeError
            ? 'Larger than the 20 MiB limit.'
            : 'Could not be downloaded.',
      });
    }
  }
  return saved;
};

/** Removes uploads more than a week old, dated by their message ID. */
export const pruneAttachments = async (files: Files, now = Date.now()) => {
  const entries = await files.readdir(ROOT).catch(() => []);
  for (const { name } of entries) {
    // Other folders here, such as Think's evicted media, are left alone.
    if (
      snowflake(name) &&
      Number(BigInt(name) / 4_194_304n) + DISCORD_EPOCH < now - RETENTION_MS
    ) {
      await files.rm(`${ROOT}/${name}`, { recursive: true, force: true });
    }
  }
};
