import { dirname } from 'node:path';
import type { Workspace } from '@cloudflare/computer';
import { webFetchTool } from 'agents/webfetch/ai-sdk';
import { webSearchTool } from 'agents/websearch/ai-sdk';
import { tool } from 'ai';
import * as z from 'zod';
import { MAX_FILE_BYTES } from './attachments';
import type { Env } from './env';
import type { Sandbox } from './sandbox';

type WorkspaceFiles = Pick<
  Workspace['fs'],
  'mkdir' | 'readFile' | 'stat' | 'writeFile'
>;
type SandboxStub = Pick<
  DurableObjectStub<Sandbox>,
  'readFile' | 'run' | 'writeFile'
>;

/** The path inside the sandbox, or undefined for a workspace path. */
const sandboxPath = (path: string) => {
  // Without this, forgetting the prefix would save to the workspace instead.
  if (!/^(sandbox:|\/workspace)\//.test(path)) {
    throw new Error(`Start ${path} with "/workspace/" or "sandbox:/".`);
  }
  return path.startsWith('sandbox:')
    ? path.slice('sandbox:'.length)
    : undefined;
};

/** Reads a workspace file, or a sandbox file if the path starts `sandbox:/`. */
export const readFile = async (
  fs: WorkspaceFiles,
  sandbox: SandboxStub,
  path: string,
): Promise<ArrayBuffer> => {
  const inSandbox = sandboxPath(path);
  if (inSandbox) {
    return sandbox.readFile(inSandbox);
  }
  if ((await fs.stat(path)).size > MAX_FILE_BYTES) {
    throw new Error(`${path} is larger than the 20 MiB limit.`);
  }
  return new Response(await fs.readFile(path)).arrayBuffer();
};

/** Tools for the web, and for the sandbox and its files. */
export const workTools = (
  env: Env,
  fs: WorkspaceFiles,
  sandbox: SandboxStub,
) => ({
  // Plain function tools, so every model in MODELS can use them. A stored
  // Exa key is used if the gateway has one, otherwise AI Gateway credits.
  web_search: webSearchTool({ binding: env.AI, provider: 'exa', limit: 10 }),
  web_fetch: webFetchTool({ binding: env.AI }),
  sandbox_exec: tool({
    description:
      'Run a bash command as root in a real Linux container with mise, git and curl. Files and installed tools stay between calls until the container has been unused for 5 minutes; isNew is true when a command got an empty one. Commands stop after 5 minutes with exit code 124 or 137. All output is returned, so keep it short with tail, grep or a file. Send the output of a background program to a file, or the command may wait for it.',
    inputSchema: z.strictObject({
      command: z.string().min(1).max(20_000),
    }),
    execute: ({ command }) => sandbox.run(command),
  }),
  sandbox_copy: tool({
    description:
      'Copy one file between the workspace and the sandbox, replacing any file already there. Paths start with "/workspace/", or "sandbox:/" for the sandbox, such as from "/workspace/data.csv" to "sandbox:/root/data.csv". Files can be up to 20 MiB. For a folder or many files, make a tar archive first. isNew is true when the file went into an empty sandbox.',
    inputSchema: z.strictObject({
      from: z.string().min(1).max(1000),
      to: z.string().min(1).max(1000),
    }),
    execute: async ({ from, to }) => {
      const content = await readFile(fs, sandbox, from);
      const bytes = content.byteLength;
      const inSandbox = sandboxPath(to);
      if (inSandbox) {
        return { bytes, ...(await sandbox.writeFile(inSandbox, content)) };
      }
      await fs.mkdir(dirname(to), { recursive: true });
      await fs.writeFile(to, new Uint8Array(content));
      return { bytes };
    },
  }),
});
