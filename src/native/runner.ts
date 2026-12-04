import { fork } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { constants } from 'node:os';
import { join, relative, sep } from 'node:path';
import { removeSessionTree } from './volume.js';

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

export interface SrtShellOptions {
  /** A private directory on the protected volume, outside the mounted pod tree. */
  scratchDirectory: string;
  signal?: AbortSignal;
  /** Called after the sandboxed shell starts, before its exit is reported. */
  onStarted?: () => void;
}

/** Run one native session. The caller owns the lifetime of both protected directories. */
export async function runSrtShell(workspace: string, command: string | undefined, options: SrtShellOptions): Promise<number> {
  requireSrt();
  options.signal?.throwIfAborted();
  const root = await realpath(workspace);
  const scratch = await realpath(options.scratchDirectory);
  const scratchPath = relative(root, scratch);
  if (scratchPath !== '..' && !scratchPath.startsWith('..' + sep)) {
    throw new Error('SRT control files must live outside the pod workspace.');
  }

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
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    worker.on('message', message => {
      if (message === 'started') options.onStarted?.();
    });
    const send = (message: string): void => {
      if (worker.connected) worker.send(message, () => { /* A closing worker has already received its stop. */ });
    };
    const interrupt = (): void => send('interrupt');
    const cancel = (): void => send('cancel');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', cancel);
    process.on('SIGHUP', cancel);
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const exit = new Promise<number>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
      });
      worker.send({ command }, (error) => { if (error && worker.connected) cancel(); });
      if (options.signal?.aborted) cancel();
      return await exit;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', cancel);
      process.off('SIGHUP', cancel);
    }
  } finally {
    await removeSessionTree(control);
  }
}
