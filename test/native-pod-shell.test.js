import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { configure, fs, InMemory } from '@zenfs/core';
import { createZenFsPod } from '@artipod/core';
import { createNativePodShell } from '@artipod/core/native';
import { createSandbox } from '@artipod/core/sandbox';
import { createSandboxTools } from '@artipod/core/agent';

const linux = process.platform === 'linux';
const root = process.env.ARTIPOD_SRT_TMPDIR ?? '/dev/shm';
const checkedRoot = async (t) => {
  const directory = await mkdtemp(join(root, 'p-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};
const sandbox = async () => {
  await configure({ mounts: { '/': InMemory } });
  return createSandbox({ zfs: fs, cwd: '/' });
};

test('the packaged public factory validates options and rejects unsupported hosts', async () => {
  const base = await sandbox();
  assert.throws(() => createNativePodShell(base, { root: 'relative' }), /absolute/);
  assert.throws(() => createNativePodShell(base, { root, timeoutMs: 0 }), /timeout/);
  const shell = createNativePodShell(base, { root });
  if (!linux) await assert.rejects(shell.exec('true'), /Linux/);
  shell.dispose();
  await assert.rejects(shell.exec('true'), { name: 'AbortError' });
});

test('verification failure prevents reading or copying virtual files', { skip: !linux }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'artipod-root-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, 'file');
  await writeFile(file, '');
  const base = await sandbox();
  const shell = createNativePodShell({
    ...base, zfs: { get promises() { throw new Error('pod data accessed'); } },
  }, { root: file });
  await assert.rejects(shell.exec('true'), /root must/);
  shell.dispose();
});

test('native Bash and agent file tools use the same pod, including writes before a nonzero exit', { skip: !linux }, async t => {
  const working = await checkedRoot(t);
  const base = await sandbox();
  const shell = createNativePodShell(base, { root: working });
  t.after(() => shell.dispose());
  const tools = createSandboxTools(shell);
  await tools.get('create_file').execute({ filePath: '/data.csv', content: 'name\nAda\nGrace\n' });
  const response = await tools.get('bash').execute({
    command: `python3 -I -B -c "import csv, pathlib; pathlib.Path('count.txt').write_text(str(len(list(csv.DictReader(open('data.csv'))))))"; exit 7`,
  });
  assert.equal(response.success, true);
  assert.equal(JSON.parse(response.content).exitCode, 7);
  assert.match((await tools.get('read_file').execute({ filePath: '/count.txt' })).content, /2/);
  assert.equal((await shell.exec('cat count.txt')).stdout, '2');
  const verbose = await shell.exec("python3 -I -B -c \"import sys; print('x'*150000); print('y'*150000, file=sys.stderr)\"");
  for (const stream of [verbose.stdout, verbose.stderr]) {
    assert.match(stream, /\[output truncated\]$/);
    assert.ok(Buffer.byteLength(stream) < 33_000);
  }
  assert.deepEqual(await readdir(working), []);
});

test('timeout does not reconcile unconfirmed changes', { skip: !linux }, async t => {
  const working = await checkedRoot(t);
  const base = await sandbox();
  const shell = createNativePodShell(base, { root: working, timeoutMs: 2000 });
  t.after(() => shell.dispose());
  await assert.rejects(shell.exec('printf unfinished > partial.txt; sleep 20'), { name: 'TimeoutError' });
  await assert.rejects(base.zfs.promises.stat('/partial.txt'));
  assert.deepEqual(await readdir(working), []);
});

test('pod observers see reconciled native edits at the live command boundary', { skip: !linux }, async t => {
  const working = await checkedRoot(t);
  const pod = await createZenFsPod({
    mounts: [{ name: 'root', path: '/', mode: 'rw', source: { kind: 'backend', backend: 'memory' } }],
  });
  t.after(() => pod.dispose());
  await pod.zfs.promises.mkdir('/project');
  const shell = createNativePodShell(pod.createSandbox({ confineTo: '/project' }), { root: working });
  t.after(() => shell.dispose());
  const observed = [];
  pod.events.on('fs:changed', event => {
    observed.push([event.origin, pod.zfs.existsSync('/project/output')]);
  });
  assert.equal((await shell.exec('printf result > output; chmod 000 output; exit 7')).exitCode, 7);
  assert.equal(pod.zfs.statSync('/project/output').mode & 0o777, 0);
  const reopened = await shell.exec('chmod 400 output && cat output', { transient: true });
  assert.equal(reopened.stdout, 'result');
  assert.deepEqual(observed, [['exec', true]]);
});

async function waitFor(check) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the native session');
    await delay(40);
  }
}

test('SIGINT during staging retires the decrypted checkout', { skip: !linux, timeout: 15000 }, async t => {
  const working = await checkedRoot(t);
  const worker = fork(new URL('../dist/native/pod-shell-worker.js', import.meta.url), [], {
    env: { PATH: process.env.PATH, ARTIPOD_SRT_TMPDIR: working },
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { if (worker.exitCode === null && !worker.signalCode) worker.kill('SIGKILL'); });
  const exit = once(worker, 'exit');
  const [ready] = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
  assert.ok(ready.directory, ready.error);
  await writeFile(join(ready.directory, 'staged.txt'), 'fixture');
  worker.kill('SIGINT');
  const [code, signal] = await exit;
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.deepEqual(await readdir(working), []);
});

test('cancelling a stalled virtual file read releases the checkout for the next command', { skip: !linux, timeout: 20000 }, async t => {
  const working = await checkedRoot(t);
  const base = await sandbox();
  await base.zfs.promises.writeFile('/example', 'complete');
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let stall = true;
  const fs = Object.create(base.zfs.promises);
  fs.readFile = async (...args) => {
    if (stall) {
      stall = false;
      reading.resolve();
      await resume.promise;
    }
    return base.zfs.promises.readFile(...args);
  };
  const shell = createNativePodShell({ ...base, zfs: { promises: fs } }, { root: working });
  t.after(() => { resume.resolve(); shell.dispose(); });
  const controller = new AbortController();
  const first = shell.exec('true', { signal: controller.signal });
  const rejected = assert.rejects(first, { name: 'AbortError' });
  await reading.promise;
  controller.abort();
  await rejected;
  assert.deepEqual(await readdir(working), []);
  assert.equal((await shell.exec('cat example')).stdout, 'complete');
  resume.resolve();
  assert.deepEqual(await readdir(working), []);
});

test('a lost worker terminates its native command and retires its protected checkout', { skip: !linux }, async t => {
  const working = await checkedRoot(t);
  const source = `
    import { workerData } from 'node:worker_threads';
    import { createNativePodShell } from ${JSON.stringify(import.meta.resolve('@artipod/core/native'))};
    import { createSandbox } from ${JSON.stringify(import.meta.resolve('@artipod/core/sandbox'))};
    import { configure, InMemory, fs } from ${JSON.stringify(import.meta.resolve('@zenfs/core'))};
    await configure({ mounts: { '/': InMemory } });
    const shell = createNativePodShell(createSandbox({ zfs: fs, cwd: '/' }), { root: workerData });
    await shell.exec('touch started; sleep 60');
  `;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), { workerData: working });
  try {
    await waitFor(async () => {
      for (const dir of await readdir(working)) {
        if (await access(join(working, dir, 'w', 'started')).then(() => true, () => false)) return true;
      }
      return false;
    });
  } finally { await worker.terminate(); }
  await waitFor(async () => !(await readdir(working)).length);
});
