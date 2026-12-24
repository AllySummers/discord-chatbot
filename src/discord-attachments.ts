/* oxlint-disable eslint/no-await-in-loop -- Bound memory and poll for completed CMA uploads. */
import type Anthropic from '@anthropic-ai/sdk';
import * as z from 'zod';
// oxlint-disable-next-line import/extensions -- provisioning runs TypeScript directly
import { DiscordToolError } from './discordkit-rest.ts';

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export const attachmentsSchema = z
  .array(
    z.strictObject({
      filename: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/)
        .describe('Unique basename with extension; no directory or path.'),
      text: z
        .string()
        .max(MAX_ATTACHMENT_BYTES)
        .optional()
        .describe(
          'Exact UTF-8 file content for a text file. Omit to attach a file already written to /mnt/session/outputs/ in the current CMA session.',
        ),
    }),
  )
  .min(1)
  .max(10)
  .optional()
  .describe('Up to 10 files, 8 MiB total. Use unique filenames.');

export type LoadOutputFiles = (
  filenames: string[],
  maxBytes: number,
) => Promise<Map<string, Blob>>;

// Only the server-owned channel session can be used for listing and downloading
// its generated files. Never accept a session or file ID or URL from the agent.
export const downloadSessionOutputs = async (
  client: Anthropic,
  sessionId: string,
  filenames: string[],
  maxBytes: number,
): Promise<Map<string, Blob>> => {
  try {
    // CMA output files may take a few seconds to appear after a tool pause.
    for (const delay of [0, 1000, 2000, 4000]) {
      if (delay) {
        // oxlint-disable-next-line promise/avoid-new -- Workers use callback-based timers.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
        });
      }
      const page = await client.beta.files.list({
        scope_id: sessionId,
        betas: ['managed-agents-2026-04-01'],
        limit: 1000,
      });
      if (page.next_page) {
        throw new DiscordToolError('Too many session files to resolve safely.');
      }
      const matches = filenames.map((filename) => {
        const files = page.data.filter(
          (file) =>
            file.filename === filename &&
            file.downloadable === true &&
            file.scope?.type === 'session' &&
            file.scope.id === sessionId,
        );
        if (files.length > 1) {
          throw new DiscordToolError(
            `Multiple outputs named ${filename}. Copy the intended file to a unique filename in /mnt/session/outputs/.`,
          );
        }
        return files[0];
      });
      if (matches.some((file) => !file)) {
        continue;
      }
      const files = matches.filter((file) => file !== undefined);
      let total = 0;
      for (const file of files) {
        if (
          !Number.isSafeInteger(file.size_bytes) ||
          file.size_bytes <= 0 ||
          file.size_bytes > maxBytes - total
        ) {
          throw new DiscordToolError(
            'Attachments must be non-empty and at most 8 MiB in total.',
          );
        }
        total += file.size_bytes;
      }
      const outputs = new Map<string, Blob>();
      for (const file of files) {
        const response = await client.files.download(file.id);
        const blob = await response.blob();
        if (blob.size !== file.size_bytes) {
          throw new DiscordToolError('Downloaded output file size mismatch.');
        }
        outputs.set(file.filename, blob);
      }
      return outputs;
    }
    throw new DiscordToolError(
      'One or more output files are not available yet. Write them to /mnt/session/outputs/ with unique filenames and try again.',
    );
  } catch (error) {
    if (error instanceof DiscordToolError) {
      throw error;
    }
    throw new DiscordToolError(
      'Could not retrieve the requested CMA output files.',
    );
  }
};

export const buildAttachmentFiles = async (
  attachments: z.output<typeof attachmentsSchema>,
  loadOutputs?: LoadOutputFiles,
) => {
  if (!attachments?.length) {
    return;
  }
  if (
    new Set(attachments.map(({ filename }) => filename)).size !==
    attachments.length
  ) {
    throw new DiscordToolError('Attachment filenames must be unique.');
  }
  const blobs = new Map<string, Blob>();
  const outputNames: string[] = [];
  let remaining = MAX_ATTACHMENT_BYTES;
  for (const { filename, text } of attachments) {
    if (text === undefined) {
      outputNames.push(filename);
      continue;
    }
    const blob = new Blob([text], {
      type: filename.endsWith('.json')
        ? 'application/json'
        : 'text/plain;charset=utf-8',
    });
    if (blob.size === 0 || blob.size > remaining) {
      throw new DiscordToolError(
        'Attachments must be non-empty and at most 8 MiB in total.',
      );
    }
    remaining -= blob.size;
    blobs.set(filename, blob);
  }
  if (outputNames.length) {
    if (!loadOutputs) {
      throw new DiscordToolError('CMA output attachments are unavailable.');
    }
    const outputs = await loadOutputs(outputNames, remaining);
    for (const filename of outputNames) {
      const blob = outputs.get(filename);
      if (!blob || blob.size === 0 || blob.size > remaining) {
        throw new DiscordToolError(
          'Attachments must be available, non-empty and at most 8 MiB in total.',
        );
      }
      remaining -= blob.size;
      blobs.set(filename, blob);
    }
  }
  return attachments.map(({ filename }) => {
    const blob = blobs.get(filename);
    if (!blob) {
      throw new DiscordToolError('Attachment could not be prepared.');
    }
    return {
      filename,
      content: blob,
      contentType: blob.type || 'application/octet-stream',
    };
  });
};
