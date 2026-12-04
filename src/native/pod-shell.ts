import { fork } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import type { Sandbox, SandboxExecOptions, SandboxExecResult } from '../sandbox/types.js';
import type { SrtSocketEndpoint } from './runner.js';
import type { ShellReply, ShellRequest } from './pod-shell-worker.js';
import { withNativeProjectTree } from './project-tree.js';

export interface NativePodShellOptions {
  /** Existing Linux directory on an Artipod-verified protected filesystem. */
  root: string;
  /** Host-owned Unix socket exposed on one loopback port inside the isolated network namespace. */
  endpoint?: SrtSocketEndpoint;
  /** Deadline per command, including checkout and reconciliation. Default 30 seconds. */
  timeoutMs?: number;
  /** Maximum staged or returned tree size. Defaults are 4096 entries and 64 MiB. */
  maxEntries?: number;
  maxBytes?: number;
}

async function execute(sandbox: Sandbox, options: NativePodShellOptions, command: string, signal: AbortSignal): Promise<SandboxExecResult> {
  signal.throwIfAborted();
  if (process.platform !== 'linux') throw new Error('Native pod shell commands require Linux PID namespace teardown');
  const child = fork(new URL('./pod-shell-worker.js', import.meta.url), [], {
    execArgv: [],
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C.UTF-8', ARTIPOD_SRT_TMPDIR: options.root },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ended = new AbortController();
  const exit = once(child, 'exit').finally(() => ended.abort());
  const checkoutSignal = AbortSignal.any([signal, ended.signal]);
  const receive = async () => {
    const [message] = await once(child, 'message', { signal: ended.signal });
    signal.throwIfAborted();
    const reply = message as ShellReply;
    if ('error' in reply) throw new Error(reply.error);
    return reply;
  };
  const send = (request: ShellRequest) => { if (child.connected) child.send(request, () => {}); };
  const cancel = () => send('cancel');
  signal.addEventListener('abort', cancel, { once: true });
  let outcome: { result: SandboxExecResult } | { error: unknown };
  try {
    const ready = await receive();
    if (!('directory' in ready)) throw new Error('The native checkout did not open');
    const result = await withNativeProjectTree(sandbox.zfs, ready.directory, async () => {
      const response = receive();
      send({ command, endpoint: options.endpoint });
      const result = await response;
      if (!('result' in result)) throw new Error('The native pod command did not return a result');
      return result.result;
    }, { signal: checkoutSignal, maxEntries: options.maxEntries, maxBytes: options.maxBytes });
    outcome = { result };
  } catch (error) {
    outcome = { error };
  } finally {
    signal.removeEventListener('abort', cancel);
    send('finish');
  }
  const [code] = await exit;
  if (code !== 0) {
    const cleanup = new Error('The native pod shell could not confirm checkout cleanup');
    if ('error' in outcome) throw new AggregateError([outcome.error, cleanup], cleanup.message, { cause: outcome.error });
    throw cleanup;
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}

/**
 * Give the agent tool factory a native Bash over the supplied sandbox's virtual
 * root. Each exec starts fresh. File tools share the same zfs; callers own the
 * pod basis and its push/merge policy. Dispose cancels an active checkout.
 */
export function createNativePodShell(sandbox: Sandbox, options: NativePodShellOptions): Sandbox {
  if (!isAbsolute(options.root)) throw new Error('A native pod shell requires an absolute protected root');
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('Invalid native shell timeout');
  for (const limit of [options.maxBytes, options.maxEntries]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Invalid native shell tree limit');
  }
  const config = { ...options, endpoint: options.endpoint && { ...options.endpoint } };
  const lifetime = new AbortController();
  let busy = false;
  return {
    fs: sandbox.fs, zfs: sandbox.zfs, identity: sandbox.identity, namespace: sandbox.namespace,
    notifyExecChanges: () => sandbox.notifyExecChanges?.(),
    getCwd: () => '/', getEnv: () => ({}), customCommands: [],
    complete: async (line) => ({ candidates: [], replaceStart: line.length }),
    async exec(command: string, opts?: SandboxExecOptions) {
      if (busy) throw new Error('A native command is already using this pod shell');
      const signals = [lifetime.signal, AbortSignal.timeout(timeout)];
      if (opts?.signal) signals.push(opts.signal);
      busy = true;
      try {
        const result = await execute(sandbox, config, command, AbortSignal.any(signals));
        if (!opts?.transient) sandbox.notifyExecChanges?.();
        return result;
      }
      finally { busy = false; }
    },
    dispose() {
      lifetime.abort();
      sandbox.dispose();
    },
  };
}
