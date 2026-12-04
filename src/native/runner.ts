import { fork } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { constants } from 'node:os';
import { join } from 'node:path';
import { removeSessionTree } from './volume.js';
import { assertSrtSessionPaths } from './writable-path.js';
export { assertSrtWritablePath } from './writable-path.js';

export function requireSrt(): void {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('The SRT runtime requires macOS or Linux.');
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    throw new Error('The SRT runtime requires Node.js 22.12 or later.');
  }
  try {
    import.meta.resolve('@anthropic-ai/sandbox-runtime');
  } catch {
    throw new Error('Install the optional @anthropic-ai/sandbox-runtime dependency to use --runtime srt.');
  }
}

export interface SrtSocketEndpoint {
  socketPath: string;
  port: number;
}

export interface SrtShellOptions {
  /** Available only when supplied by the embedding host, never read from a command. */
  endpoint?: SrtSocketEndpoint;
  /** A private directory on the protected volume, outside the mounted pod tree. */
  scratchDirectory: string;
  signal?: AbortSignal;
  /** Called after the sandboxed shell starts, before its exit is reported. */
  onStarted?: () => void;
  /** Agent integrations drain the two pipes. The CLI inherits its terminal. */
  onOutput?: (stream: 'stdout' | 'stderr', bytes: Buffer) => void;
}

/** Run one native session. The caller owns the lifetime of both protected directories. */
export async function runSrtShell(workspace: string, command: string | undefined, options: SrtShellOptions): Promise<number> {
  requireSrt();
  options.signal?.throwIfAborted();
  const root = await realpath(workspace);
  const scratch = await realpath(options.scratchDirectory);
  await assertSrtSessionPaths(root, scratch);

  // The SDK uses process-wide policy, environment, cwd and proxy sockets.
  // Give each invocation a trusted supervisor with its own environment.
  const control = await mkdtemp(join(scratch, 's-'));
  try {
    // Linux sockaddr_un has 107 usable pathname bytes. The SDK gives its
    // longest per-session socket a 16-hex-digit identifier.
    if (process.platform === 'linux' && Buffer.byteLength(join(control, 'claude-socks-0000000000000000.sock')) > 107) {
      throw new Error('SRT proxy socket path is too long. Choose a shorter protected --pods or ARTIPOD_SRT_TMPDIR path.');
    }
    const temporary = join(control, 'tmp');
    await mkdir(temporary, { mode: 0o700 });
    const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
    const worker = fork(new URL('./srt-worker.js', import.meta.url), [root, temporary], {
      cwd: root,
      detached: true,
      execArgv: [],
      env: {
        PATH: process.platform === 'darwin' ? '/Library/Developer/CommandLineTools/usr/bin:' + systemPath : systemPath,
        HOME: temporary, TMPDIR: control, CLAUDE_CODE_TMPDIR: temporary,
        LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
        TERM: process.env.TERM ?? 'dumb',
        SHELL: '/bin/bash', HISTFILE: '/dev/null', BASH_SILENCE_DEPRECATION_WARNING: '1',
      },
      stdio: options.onOutput ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    if (options.onOutput) {
      worker.stdout!.on('data', (bytes: Buffer) => options.onOutput!('stdout', bytes));
      worker.stderr!.on('data', (bytes: Buffer) => options.onOutput!('stderr', bytes));
    }
    let started = false;
    let completedCode: number | undefined;
    worker.on('message', message => {
      if (message === 'started') {
        started = true;
        options.onStarted?.();
      } else if (message && typeof message === 'object' && 'completedCode' in message && typeof message.completedCode === 'number') {
        completedCode = message.completedCode;
      }
    });
    const send = (message: string): void => {
      if (worker.connected) worker.send(message, () => { /* A closing worker has already received its stop. */ });
    };
    const interrupt = (): void => send('interrupt');
    let escalation: NodeJS.Timeout | undefined;
    const cancel = (): void => {
      send('cancel');
      // Linux SRT uses die-with-parent and an isolated PID namespace. Give its
      // normal teardown time, then stop a stalled noninteractive supervisor.
      if (options.onOutput && process.platform === 'linux' && !escalation) {
        escalation = setTimeout(() => worker.kill('SIGKILL'), 5_000);
        escalation.unref();
      }
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', cancel);
    process.on('SIGHUP', cancel);
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const exit = new Promise<number>((resolve, reject) => {
        worker.once('error', reject);
        // Capturing hosts require all inherited pipe writers to close before
        // reading files or deciding that output and namespace teardown are done.
        worker.once(options.onOutput ? 'close' : 'exit', (code: number | null, signal: NodeJS.Signals | null) =>
          resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
      });
      worker.send({ command, confirmExit: !!options.onOutput, endpoint: options.endpoint }, (error) => { if (error && worker.connected) cancel(); });
      if (options.signal?.aborted) cancel();
      const status = await exit;
      if (options.onOutput && started && completedCode !== status) {
        throw new Error('SRT supervisor did not confirm a completed command and confinement cleanup');
      }
      return status;
    } finally {
      clearTimeout(escalation);
      options.signal?.removeEventListener('abort', cancel);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', cancel);
      process.off('SIGHUP', cancel);
    }
  } finally {
    await removeSessionTree(control);
  }
}
