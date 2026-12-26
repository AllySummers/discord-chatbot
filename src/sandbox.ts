import { executor } from '@cloudflare/computer/remote-exec';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { MAX_FILE_BYTES } from './attachments';
import type { Env } from './env';

const IDLE_MS = 300_000;

/**
 * The sandbox's only way out: web requests, sent as this Worker's own. Requests
 * to GitHub get the bot's token here, so the container never holds it.
 */
export class SandboxEgress extends WorkerEntrypoint<Env> {
  public override fetch(request: Request) {
    const { protocol, host } = new URL(request.url);
    const token = this.env.GITHUB_TOKEN;
    // git takes the token as a password; the API takes it as it is.
    const authorization = {
      'github.com': `Basic ${btoa(`x-access-token:${token}`)}`,
      'api.github.com': `Bearer ${token}`,
      'uploads.github.com': `Bearer ${token}`,
    }[host];
    if (protocol !== 'https:' || !authorization) {
      return fetch(request);
    }
    const headers = new Headers(request.headers);
    headers.set('Authorization', authorization);
    return fetch(new Request(request, { headers }));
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

  /** Has the container fetch a URL, so the Worker never holds the file. */
  public async download(url: string, path: string, maxBytes: number) {
    const { exitCode } = await this.exec(
      [
        'curl',
        '--fail',
        '--silent',
        '--location',
        '--create-dirs',
        '--remove-on-error',
        '--max-time',
        '240',
        '--max-filesize',
        String(maxBytes),
        '--output',
        path,
        // The URL is signed, so pass it on stdin to hide it from `ps`.
        '--config',
        '-',
      ],
      new Blob([`url = "${url}"`]).stream(),
    );
    if (exitCode !== 0) {
      throw new Error('Download failed.');
    }
  }

  private async copy(command: string[], stdin?: ReadableStream<Uint8Array>) {
    const { exitCode, output } = await this.exec(
      ['timeout', '60', ...command],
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
      env: {
        HOME: '/root',
        MISE_DATA_DIR: '/mise',
        // mise's gh won't run in a clone whose mise config it doesn't trust.
        MISE_TRUSTED_CONFIG_PATHS: '/',
        // gh won't run without a token. SandboxEgress replaces this one.
        GH_TOKEN: 'added-by-sandbox-egress',
      },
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
