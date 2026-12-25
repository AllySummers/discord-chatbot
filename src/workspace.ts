import { Workspace } from '@cloudflare/computer';
import { CodemodeBackend } from '@cloudflare/computer/backends/codemode';
import { WorkerShellBackend } from '@cloudflare/computer/backends/worker-shell';
import { createGitClient } from '@cloudflare/computer/git';
import curl from '@cloudflare/computer/shell/curl';
import jq from '@cloudflare/computer/shell/jq';
import type { Env } from './env';
import { gitFetch } from './git-fetch';

const SHELL_TIMEOUT_MS = 60_000;

/**
 * The shell has no time limit of its own. An abort signal cannot supply one,
 * because the shell returns nothing to cancel until the command has finished.
 */
class TimedShellBackend extends WorkerShellBackend {
  public override async connect() {
    const handle = await super.connect();
    const { shell } = handle.rpc;
    const exec: typeof shell.exec = (input) =>
      shell.exec({ ...input, timeoutMs: SHELL_TIMEOUT_MS });
    return { ...handle, rpc: { ...handle.rpc, shell: { ...shell, exec } } };
  }
}

/** The channel's files, with a shell and a JavaScript runner over them. */
const baseWorkspace = (ctx: DurableObjectState, env: Env) =>
  new Workspace({
    storage: ctx.storage,
    syncTelemetryEnabled: false,
    output: { maxBytes: 8192, keep: 4 },
    git: createGitClient({ fetch: gitFetch }),
    defaultGitIdentity: { name: 'duckpond', email: 'duckpond@localhost' },
    backends: [
      new TimedShellBackend({
        id: 'shell',
        loader: env.LOADER,
        workspace: { binding: 'CONVERSATIONS', id: ctx.id.toString() },
        ctx,
        commands: [curl, jq],
        egress: { mode: 'direct' },
      }),
      new CodemodeBackend({
        loader: env.LOADER,
        globalOutbound: null,
        root: '/workspace',
        access: 'read',
        defaultTimeoutMs: 3000,
        maxTimeoutMs: 5000,
        maxCpuMs: 1000,
        maxCapabilityCalls: 64,
        maxResultBytes: 16_384,
        maxStdioBytes: 16_384,
        maxRetainedExecutions: 5,
      }),
    ],
  });

/** A conversation's workspace, able to pass large files to its sandbox. */
export const createWorkspace = (...args: Parameters<typeof baseWorkspace>) => {
  const [ctx, env] = args;
  const workspace = baseWorkspace(...args);
  Object.assign(workspace.fs, {
    saveToSandbox: (url: string, path: string, maxBytes: number) =>
      env.SANDBOXES.getByName(ctx.id.name ?? '').download(url, path, maxBytes),
  });
  return workspace;
};
