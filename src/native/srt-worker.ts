// Private CLI supervisor. Only its parent sends commands or changes the lifetime.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, lstat, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SrtSocketEndpoint } from './runner.js';
import type { Readable } from 'node:stream';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';

const [workspace, temporary] = process.argv.slice(2);
const stopped = new AbortController();
let workload: ChildProcess | undefined;

function signalWorkload(signal: NodeJS.Signals): void {
  if (!workload?.pid) return;
  try {
    process.kill(-workload.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

let termination: NodeJS.Timeout | undefined;
let interactive = false;

function stop(): void {
  stopped.abort();
  if (workload && !termination) {
    // Interactive Bash forwards SIGHUP to its active jobs. Bound the grace period
    // for programs that install their own signal handlers.
    signalWorkload('SIGHUP');
    termination = setTimeout(() => signalWorkload('SIGKILL'), 500);
    termination.unref();
  }
}

/** Build the relay in the host-owned control directory outside the writable checkout. */
async function unixRelay({ socketPath, port }: SrtSocketEndpoint, applyPath: string) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      !/^\/[A-Za-z0-9_./-]+$/.test(socketPath) || await realpath(socketPath) !== socketPath) {
    throw new Error('Invalid native socket endpoint');
  }
  const socket = await lstat(socketPath);
  const parent = await lstat(dirname(socketPath));
  const uid = process.getuid!();
  if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600 ||
      !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) {
    throw new Error('Native socket endpoint requires a private host-owned socket and directory');
  }
  await access('/usr/bin/socat');
  const relay = join(dirname(temporary), 'apply-relay');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(relay, [
    '#!/bin/sh',
    '/usr/bin/socat TCP4-LISTEN:' + port + ',bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:' + quote(socketPath) + ' >/dev/null 2>&1 &',
    'exec ' + quote(applyPath) + ' "$@"', '',
  ].join('\n'), { mode: 0o500, flag: 'wx' });
  return relay;
}

async function run(command?: string, endpoint?: SrtSocketEndpoint): Promise<number> {
  const darwin = process.platform === 'darwin';
  if (!darwin && process.platform !== 'linux') throw new Error('SRT requires macOS or Linux.');
  const literal = (path: string) => ({ path, literal: true as const });
  const systemPaths = ['/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/usr/share', '/bin', '/sbin'];
  let seccomp: { applyPath: string } | undefined;
  if (darwin) {
    if (endpoint) throw new Error('Native socket endpoints require Linux network namespaces');
    await access('/usr/bin/sandbox-exec');
    systemPaths.push('/System/Library', '/Library/Developer/CommandLineTools/usr/bin',
      '/Library/Developer/CommandLineTools/Library/Frameworks', '/dev/null', '/dev/tty',
      '/dev/zero', '/dev/random', '/dev/urandom');
  } else {
    const packageEntry = import.meta.resolve('@anthropic-ai/sandbox-runtime');
    const applyPath = fileURLToPath(new URL('../vendor/seccomp/' + process.arch + '/apply-seccomp', packageEntry));
    await access(applyPath);
    if (endpoint) {
      const relay = await unixRelay(endpoint, applyPath);
      systemPaths.push(relay, endpoint.socketPath);
      seccomp = { applyPath: relay };
    } else {
      seccomp = { applyPath };
    }
    systemPaths.push('/lib', '/lib64', '/usr/lib64', '/etc/alternatives', '/etc/ld.so.cache', applyPath);
  }
  const readable: string[] = [];
  for (const path of systemPaths) {
    try { readable.push(await realpath(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const metadata = literal(join(workspace, '.artipod'));
  const policy: SandboxRuntimeConfig = {
    network: { allowedDomains: [], deniedDomains: ['*'], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
    filesystem: {
      denyRead: ['/', metadata],
      allowRead: [workspace, temporary, ...readable].map(literal),
      allowWrite: [workspace, temporary].map(literal),
      // SRT includes these shared temporary locations in its default write paths.
      denyWrite: [metadata, '/tmp/claude', '/private/tmp/claude'],
    },
    allowPty: false, allowAppleEvents: false, enableWeakerNestedSandbox: false, enableWeakerNetworkIsolation: false,
    seccomp,
  };
  const dependencies = await SandboxManager.checkDependenciesAsync();
  const unavailable = [...dependencies.errors, ...dependencies.warnings];
  if (unavailable.length) throw new Error('SRT prerequisites: ' + unavailable.join(', '));
  stopped.signal.throwIfAborted();
  try {
    await SandboxManager.initialize(policy, undefined, false);
    stopped.signal.throwIfAborted();
    if (!SandboxManager.isSandboxingEnabled()) throw new Error('SRT confinement was not initialized.');
    if (!darwin) {
      // With a deny on /, re-open only the two manager-owned socket paths.
      const sockets = [SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()];
      if (sockets.some(socket => !socket)) throw new Error('SRT network isolation was not initialized.');
      SandboxManager.updateConfig({
        ...policy, filesystem: {
          ...policy.filesystem,
          allowRead: [...(policy.filesystem.allowRead ?? []), ...sockets.map(socket => literal(socket!))],
        },
      });
    }
    interactive = command === undefined && process.stdin.isTTY === true;
    // Linux creates /dev/pts inside the PID/network sandbox. Its terminal relay
    // supplies job control there without granting access to the host's PTYs.
    let shellCommand = command ?? 'exec /bin/bash --noprofile --norc -s';
    if (interactive) {
      await access('/usr/bin/script');
      // Seatbelt limits terminal ioctls. With stderr behind a relay, macOS
      // Bash uses the terminal's existing process group instead of creating
      // jobs it cannot make foreground. Only the relay ignores SIGINT.
      shellCommand = darwin
        ? 'exec 9>&1; /bin/bash --noprofile --norc --noediting -i 2>&1 1>&9 9>&- | (trap "" INT; exec /bin/cat >&2); exit ${PIPESTATUS[0]}'
        : 'exec /usr/bin/script -qe -c "exec /bin/bash --noprofile --norc -i" /dev/null';
    }
    // An opaque ID keeps command text out of the macOS kernel violation tag.
    // FD 3 carries one startup byte back from *inside* the OS sandbox. A
    // successfully spawned wrapper alone does not establish confinement.
    const confirmedShell = 'printf S >&3 || exit 125\nexec 3>&-\n' + shellCommand;
    const wrapped = await SandboxManager.wrapWithSandboxArgv(confirmedShell, '/bin/bash', undefined,
      stopped.signal, workspace, { commandId: randomUUID() });
    stopped.signal.throwIfAborted();
    // macOS allocates the terminal outside Seatbelt. Pass the exact wrapped
    // argv to BSD script and discard its transcript in /dev/null.
    const argv = interactive && darwin ? ['/usr/bin/script', '-qe', '/dev/null', ...wrapped.argv] : wrapped.argv;
    const child = spawn(argv[0], argv.slice(1), {
      cwd: workspace, env: wrapped.env, detached: true, stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
    });
    workload = child;
    let acknowledged: Promise<void> | undefined;
    (child.stdio[3] as Readable).once('data', () => {
      if (process.connected) {
        acknowledged = new Promise(resolve => process.send!('started', () => resolve()));
      }
    });
    child.once('exit', () => signalWorkload('SIGKILL'));
    const status = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
    });
    await acknowledged;
    return status;
  } finally {
    // Ordinary background jobs share the workload group. Linux also reaps its
    // PID namespace. On macOS the owning session revokes the native mount.
    clearTimeout(termination);
    signalWorkload('SIGKILL');
    SandboxManager.cleanupAfterCommand();
    await SandboxManager.reset();
  }
}

if (process.send) {
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  process.on('message', (message: unknown) => {
    if (message === 'cancel') stop();
    if (message === 'interrupt') {
      if (interactive || !workload) stop();
      else signalWorkload('SIGINT');
    }
  });
  process.once('message', async (message: unknown) => {
    try {
      if (!message || typeof message !== 'object') throw new Error('SRT startup interrupted.');
      const { command, confirmExit, endpoint } = message as { command?: string; confirmExit?: boolean; endpoint?: SrtSocketEndpoint };
      const code = await run(command, endpoint);
      process.exitCode = code;
      // The embedding host reconciles pod writes only after the workload and
      // native isolation teardown both completed. Process exit alone could
      // instead be the unexpected death of this supervisor.
      if (confirmExit && process.connected) {
        await new Promise<void>(resolve => process.send!({ completedCode: code }, () => resolve()));
      }
    } catch (error) {
      console.error('artipod srt: ' + (error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect();
    }
  });
}
