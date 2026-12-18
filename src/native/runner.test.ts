import { type ChildProcess, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { runSrtShell } from './runner.js';

vi.mock('node:child_process', async load => ({ ...await load<typeof import('node:child_process')>(), fork: vi.fn() }));
vi.mock('./writable-path.js', () => ({ assertSrtSessionPaths: vi.fn(), assertSrtWritablePath: vi.fn() }));

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('native supervisor completion', () => {
  it.each([true, false])('requires a confirmed exit for captured commands (confirmed=%s)', async confirmed => {
    const root = await mkdtemp(join(tmpdir(), 'as-'));
    const scratch = join(root, 'tmp');
    try {
      await mkdir(scratch);
      const events = new EventEmitter();
      const worker = Object.assign(events, {
        stdout: new PassThrough(), stderr: new PassThrough(), connected: true,
        send: () => queueMicrotask(() => {
          events.emit('message', 'started');
          if (confirmed) events.emit('message', { completedCode: 7 });
          events.emit('close', 7, null);
        }),
      });
      vi.mocked(fork).mockReturnValueOnce(worker as unknown as ChildProcess);
      const run = runSrtShell(root, 'exit 7', { scratchDirectory: scratch, onOutput: () => {} });
      if (confirmed) await expect(run).resolves.toBe(7);
      else await expect(run).rejects.toThrow(/did not confirm/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
