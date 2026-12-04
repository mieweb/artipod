/** Owns one checkout so loss of the calling process or worker thread retires it. */
import { on } from 'node:events';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SandboxExecResult } from '../sandbox/types.js';
import { requireSrt, runSrtShell, type SrtSocketEndpoint } from './runner.js';
import { createProtectedVolume } from './volume.js';
import { assertSrtSessionPaths } from './writable-path.js';

export type ShellReply = { directory: string } | { result: SandboxExecResult } | { error: string };
export type ShellRequest = { command: string; endpoint?: SrtSocketEndpoint } | 'cancel' | 'finish';

function send(reply: ShellReply): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.connected) return resolve();
    process.send!(reply, error => error ? reject(error) : resolve());
  });
}

function outputBuffer() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      const keep = Math.min(chunk.length, 32 * 1024 - bytes);
      if (keep) chunks.push(Buffer.from(chunk.subarray(0, keep)));
      bytes += keep;
      truncated ||= keep < chunk.length;
    },
    text: () => Buffer.concat(chunks, bytes).toString('utf8') + (truncated ? '\n[output truncated]' : ''),
  };
}

async function run(directory: string, scratchDirectory: string, command: string, signal: AbortSignal, endpoint?: SrtSocketEndpoint): Promise<SandboxExecResult> {
  const output = { stdout: outputBuffer(), stderr: outputBuffer() };
  let started = false;
  const exitCode = await runSrtShell(directory, command, {
    signal, scratchDirectory, endpoint, onStarted: () => { started = true; },
    onOutput: (stream, bytes) => output[stream].append(bytes),
  });
  signal.throwIfAborted();
  if (!started) throw new Error(`SRT could not start the pod command: ${output.stderr.text().trim() || 'no shell startup acknowledgement'}`);
  return { exitCode, stdout: output.stdout.text(), stderr: output.stderr.text() };
}

async function ownCheckout(): Promise<void> {
  const disconnected = new AbortController();
  const cancelled = new AbortController();
  process.once('disconnect', () => disconnected.abort());
  const terminated = () => { process.exitCode = 1; disconnected.abort(); };
  // A second terminal interrupt must also leave the worker alive to finish cleanup.
  process.on('SIGINT', terminated);
  process.on('SIGTERM', terminated);
  process.on('SIGHUP', terminated);
  process.on('message', request => { if (request === 'cancel') cancelled.abort(); });
  const signal = AbortSignal.any([disconnected.signal, cancelled.signal]);
  const requests = on(process, 'message', { signal: disconnected.signal });
  try {
    if (!process.connected) return;
    requireSrt();
    const root = process.env.ARTIPOD_SRT_TMPDIR!;
    const parent = await stat(root);
    if (!parent.isDirectory() || (parent.uid !== process.getuid!() && parent.uid !== 0) ||
        ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
      throw new Error('The native pod shell root must be owned by the host or root and protected against directory replacement');
    }
    signal.throwIfAborted();
    const volume = await createProtectedVolume();
    try {
      const directory = join(volume.root, 'w');
      const scratch = join(volume.root, 't');
      await mkdir(directory, { mode: 0o700 });
      await mkdir(scratch, { mode: 0o700 });
      await assertSrtSessionPaths(directory, scratch);
      signal.throwIfAborted();
      await send({ directory });
      for await (const [message] of requests) {
        const request = message as ShellRequest;
        if (request === 'finish') break;
        if (request === 'cancel') continue;
        await send({ result: await run(directory, scratch, request.command, signal, request.endpoint) });
      }
    } finally {
      await volume.close().catch(error => { process.exitCode = 1; throw error; });
    }
  } catch (error) {
    if (!disconnected.signal.aborted) {
      await send({ error: error instanceof Error ? error.message : String(error) }).catch(() => {});
    }
  } finally {
    await requests.return!();
    if (process.connected) process.disconnect();
  }
}

if (process.send) await ownCheckout();
