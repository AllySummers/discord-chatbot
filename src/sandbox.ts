import { executor } from '@cloudflare/computer/remote-exec';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './env';

const IDLE_MS = 300_000;

/** The sandbox's only way out: web requests, sent as this Worker's own. */
export class SandboxEgress extends WorkerEntrypoint<Env> {
  // oxlint-disable-next-line class-methods-use-this -- the runtime calls it
  public override fetch(request: Request) {
    return fetch(request);
  }
}

/** One Linux container per conversation, thrown away once it is idle. */
export class Sandbox extends DurableObject<Env> {
  private readonly executor = executor(
    this,
    () => ({
      image: this.ctx.container?.images.mise,
      instance: 'basic',
      entrypoint: ['sleep', 'infinity'],
      enableInternet: false,
    }),
    {
      inactivityTimeoutMs: IDLE_MS,
      outbound: () => this.ctx.exports.SandboxEgress,
    },
  );

  public async run(command: string) {
    const isNew = !this.ctx.container?.running;
    const process = await this.executor.exec(
      // exec() has no time limit, and can't stop what the command started.
      ['timeout', '--kill-after=5', '300', 'bash', '-c', command],
      {
        cwd: '/root',
        // Only PATH comes from the image once deployed; Docker passes the rest.
        env: { HOME: '/root', MISE_DATA_DIR: '/mise' },
        stderr: 'combined',
      },
    );
    const [exitCode, output] = await Promise.all([
      process.exitCode,
      new Response(process.stdout).text(),
    ]);
    return { exitCode, output, isNew };
  }
}
