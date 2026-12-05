import assert from 'node:assert/strict';
import { execFile, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { createSocketRelay } from '../dist/native/socket-relay.js';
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

test('only the opted-in command receives the private socket endpoint', { skip: !linux }, async t => {
  const directory = await checkedRoot(t);
  const socketPath = join(directory, 'reader.sock');
  let connections = 0;
  const server = createServer(socket => { connections++; socket.end('scoped'); });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await chmod(socketPath, 0o600);
  const pod = await sandbox();
  const command = 'exec 9<>/dev/tcp/127.0.0.1/13306 || exit 1; cat <&9';
  const scoped = createNativePodShell(pod, { root: directory, endpoint: { port: 13306, socketPath } });
  const result = await scoped.exec(command);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'scoped');
  assert.equal(connections, 1, 'readiness must not open the host socket');
  for (const port of [1080, 3128]) {
    const reserved = createNativePodShell(pod, { root: directory, endpoint: { port, socketPath } });
    await assert.rejects(reserved.exec('touch ran'), new RegExp(`Port ${port} is reserved`));
  }
  await assert.rejects(pod.zfs.promises.stat('/ran'), { code: 'ENOENT' });
  const ordinary = createNativePodShell(pod, { root: directory });
  assert.notEqual((await ordinary.exec(command)).exitCode, 0);
});

test('a conflicting listener cannot acknowledge startup for the native relay', { skip: !linux }, async t => {
  // Outside a fresh network namespace we can deliberately occupy the port.
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const directory = await mkdtemp(join(tmpdir(), 'artipod-relay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'service.sock');
  const upstream = createServer();
  upstream.listen(socketPath);
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  await chmod(socketPath, 0o600);

  const relay = await createSocketRelay({ socketPath, port: occupied.address().port }, '/bin/sh', directory);
  const marker = join(directory, 'agent-started');
  await assert.rejects(promisify(execFile)(relay, ['-c', 'touch "$1"', 'sh', marker], { timeout: 5000 }), {
    code: 125, stderr: /Shell relay failed to listen/,
  });
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('unsafe endpoint metadata prevents the pod command from running', { skip: !linux }, async t => {
  const working = await checkedRoot(t);
  const directory = await mkdtemp(join(working, 's-'));
  const pod = await sandbox();
  t.after(() => pod.dispose());
  const marker = 'endpoint-command-started';
  async function expectRejection(socketPath, reason) {
    const shell = createNativePodShell(pod, { root: working, endpoint: { port: 13306, socketPath } });
    await assert.rejects(shell.exec(`touch ${marker}`), reason);
    await assert.rejects(pod.zfs.promises.stat('/' + marker), { code: 'ENOENT' });
  }

  const privateSocketRequired = /requires a private host-owned socket and directory/;
  const regularFile = join(directory, 'file');
  await writeFile(regularFile, '', { mode: 0o600 });
  await expectRejection(regularFile, privateSocketRequired);

  const socketPath = join(directory, 'service.sock');
  const server = createServer();
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await chmod(socketPath, 0o600);
  const alias = join(directory, 'alias');
  await symlink(socketPath, alias);
  await expectRejection(alias, /Invalid native socket endpoint/);

  await chmod(socketPath, 0o660);
  await expectRejection(socketPath, privateSocketRequired);
  await chmod(socketPath, 0o600);
  for (const mode of [0o710, 0o701]) {
    await chmod(directory, mode);
    await expectRejection(socketPath, privateSocketRequired);
  }
});

for (const shutdown of ['cancellation', 'worker loss']) {
  test(`an active scoped relay retires on ${shutdown}`, { skip: !linux, timeout: 25000 }, async t => {
    const working = await checkedRoot(t);
    const socketPath = join(await checkedRoot(t), 'service.sock');
    const deadline = AbortSignal.timeout(12000);
    // SO_PEERCRED identifies this connection's socat child in the host PID namespace.
    const service = spawn('/usr/bin/python3', ['-I', '-u', '-c', `
import os, socket, struct, sys
with socket.socket(socket.AF_UNIX) as server:
    server.bind(sys.argv[1])
    os.chmod(sys.argv[1], 0o600)
    server.listen()
    print('listening')
    peer, _ = server.accept()
    with peer, peer.makefile('rb') as stream:
        assert stream.readline() == b'ready\\n'
        print(struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0])
        assert stream.read(1) == b''
        print('closed')
`, socketPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => service.kill());
    const records = createInterface({ input: service.stdout, signal: deadline })[Symbol.asyncIterator]();
    assert.equal((await records.next()).value, 'listening');

    const source = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { createNativePodShell } from ${JSON.stringify(import.meta.resolve('@artipod/core/native'))};
      import { createSandbox } from ${JSON.stringify(import.meta.resolve('@artipod/core/sandbox'))};
      import { configure, InMemory, fs } from ${JSON.stringify(import.meta.resolve('@zenfs/core'))};
      await configure({ mounts: { '/': InMemory } });
      const shell = createNativePodShell(createSandbox({ zfs: fs, cwd: '/' }), workerData);
      const controller = new AbortController();
      parentPort.once('message', () => controller.abort());
      try {
        await shell.exec('exec 9<>/dev/tcp/127.0.0.1/13306 || exit 1; echo ready >&9; read -r reply <&9', { signal: controller.signal });
        parentPort.postMessage('completed');
      } catch (error) {
        parentPort.postMessage(error.name);
      } finally { shell.dispose(); parentPort.close(); }
    `;
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
      workerData: { root: working, endpoint: { port: 13306, socketPath } },
    });
    try {
      const child = Number((await records.next()).value);
      assert.ok(Number.isInteger(child) && child > 0, 'service must observe the live relay');
      const status = await readFile(`/proc/${child}/status`, 'utf8');
      const listener = Number(status.match(/^PPid:\s+(\d+)$/m)[1]);
      const namespacePath = pid => `/proc/${pid}/ns/net`;
      const namespace = await readlink(namespacePath(child));
      assert.equal(await readlink(namespacePath(listener)), namespace);
      assert.notEqual(await readlink(namespacePath('self')), namespace);

      if (shutdown === 'cancellation') {
        const result = once(worker, 'message', { signal: deadline });
        worker.postMessage('cancel');
        assert.deepEqual(await result, ['AbortError']);
      } else {
        await worker.terminate();
      }
      assert.equal((await records.next()).value, 'closed');
      await waitFor(async () => {
        for (const pid of [listener, child]) {
          try { if (await readlink(namespacePath(pid)) === namespace) return false; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return !(await readdir(working)).length;
      });
    } finally {
      await worker.terminate();
    }
  });
}
