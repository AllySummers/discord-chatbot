import { executor } from '@cloudflare/computer/remote-exec';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { MAX_FILE_BYTES } from './attachments';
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
    const { exitCode, output } = await this.exec(
      // exec() has no time limit, and can't stop what the command started.
      ['timeout', '--kill-after=5', '300', 'bash', '-c', command],
    );
    return { exitCode, output: new TextDecoder().decode(output), isNew };
  }

  public async readFile(path: string) {
    // Starting an empty container would hide that the old one's files are gone.
    if (!this.ctx.container?.running) {
      throw new Error('The sandbox is not running, so it has no files.');
    }
    // One byte over the limit is enough to tell that a file is too large.
    const limit = String(MAX_FILE_BYTES + 1);
    const content = await this.copy(['head', '-c', limit, '--', path]);
    if (content.byteLength > MAX_FILE_BYTES) {
      throw new Error(`${path} is larger than the 20 MiB limit.`);
    }
    return content;
  }

  public async writeFile(path: string, content: ArrayBuffer) {
    const isNew = !this.ctx.container?.running;
    const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
    await this.copy(
      ['bash', '-c', script, 'bash', path],
      new Blob([content]).stream(),
    );
    return { isNew };
  }

  /** Streams a URL into a file, so the Worker never holds all of it. */
  public async download(url: string, path: string, maxBytes: number) {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(240_000),
    });
    if (!response.ok || !response.body) {
      throw new Error('Download failed.');
    }
    let length = 0;
    const limited = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        length += chunk.byteLength;
        if (length > maxBytes) {
          controller.error(new Error('Download is over the size limit.'));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
    try {
      await this.copy(
        ['bash', '-c', script, 'bash', path],
        response.body.pipeThrough(limited),
        '300',
      );
    } catch (error) {
      await this.copy(['rm', '-f', '--', path]);
      throw error;
    }
    return length;
  }

  private async copy(
    command: string[],
    stdin?: ReadableStream<Uint8Array>,
    seconds = '60',
  ) {
    const { exitCode, output } = await this.exec(
      ['timeout', seconds, ...command],
      stdin,
    );
    if (exitCode !== 0) {
      throw new Error(
        // A copy cut off by the time limit may have output part of the file.
        exitCode === 124 ? 'Timed out.' : new TextDecoder().decode(output),
      );
    }
    return output;
  }

  private async exec(command: string[], stdin?: ReadableStream<Uint8Array>) {
    const process = await this.executor.exec(command, {
      cwd: '/root',
      // Only PATH comes from the image once deployed; Docker passes the rest.
      env: { HOME: '/root', MISE_DATA_DIR: '/mise' },
      stderr: 'combined',
      ...(stdin && { stdin }),
    });
    const [exitCode, output] = await Promise.all([
      process.exitCode,
      new Response(process.stdout).arrayBuffer(),
    ]);
    return { exitCode, output };
  }
}
