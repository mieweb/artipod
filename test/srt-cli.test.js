// Exercise the built CLI on a real protected filesystem with SRT installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { ArtipodWorkspace } from '../dist/checkpoint-workspace.js';
import { assertProtectedDirectory, createProtectedVolume } from '../dist/native/volume.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const compiledCli = join(repo, 'dist/cli.js');

function cli(args, env, { input = '', executable = compiledCli, status = 0 } = {}) {
  const result = spawnSync(process.execPath, [executable, ...args], {
    env: { ...process.env, ...env },
    input, encoding: 'utf8', timeout: 90_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, `artipod ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

test('an imported OCI ref runs host Python, resumes by ID, and restores host and native edits', async t => {
  const volume = await createProtectedVolume();
  t.after(() => volume.close());
  await assertProtectedDirectory(volume.root);
  const env = { ARTIPOD_PODS: join(volume.root, 'pods'), ARTIPOD_STORE: join(volume.root, 'registry') };
  const source = join(volume.root, 'source');
  const ref = 'test/csv:1';
  await fs.mkdir(source);
  const csv = 'name,note\nAlice,"two\nlines"\nBob,ok\n';
  await fs.writeFile(join(source, 'data.csv'), csv);
  await fs.writeFile(join(source, 'count.py'), [
    'import csv, pathlib',
    'with open("data.csv", newline="") as stream:',
    '    count = sum(1 for row in csv.DictReader(stream))',
    'pathlib.Path("count.txt").write_text(str(count))',
    'print(count)',
  ].join('\n'));
  cli(['import', source, ref], env);
  const command = 'python3 -I -B count.py';
  const ephemeral = cli(['run', '--runtime', 'srt', '--rm', '--at', '/case', ref, '-c', 'cd case && ' + command], env);
  assert.equal(ephemeral.stdout.trim(), '2');
  await assert.rejects(fs.stat(env.ARTIPOD_PODS), { code: 'ENOENT' });
  const first = cli(['run', '--runtime', 'srt', ref, '-c', command], env);
  assert.equal(first.stdout.trim(), '2');
  const [podId] = await fs.readdir(env.ARTIPOD_PODS);
  assert.match(podId, /^[0-9a-f]{16}$/);
  assert.match(first.stderr, new RegExp(podId));
  const pod = join(env.ARTIPOD_PODS, podId);
  await assertProtectedDirectory(pod, { includeNestedMounts: true });
  assert.equal(await fs.readFile(join(pod, 'count.txt'), 'utf8'), '2');
  const workspace = await ArtipodWorkspace.open({ workspacePath: pod, storePath: join(volume.root, 'checkpoints') });
  const snapshot = await workspace.create();
  const marker = join(pod, '.artipod', 'superblock.json');
  const beforeResume = JSON.parse(await fs.readFile(marker, 'utf8'));
  const second = cli(['run', '--runtime', 'srt', '-c', 'echo keep > note.txt'], env);
  const secondId = second.stderr.match(/SRT pod ([0-9a-f]{16}) /)?.[1];
  assert.ok(secondId);
  const listedIds = () => Array.from(cli(['pods'], env).stdout.matchAll(/^([0-9a-f]{16})\s/gm), row => row[1]);
  assert.deepEqual(listedIds(), [secondId, podId]);

  await fs.appendFile(join(pod, 'data.csv'), 'Carol,host edit\n');
  const resumed = cli(['run', '--runtime', 'srt', '-it', podId.slice(0, 8)], env, { input: command + '\nexit\n' });
  assert.equal(resumed.stdout.trim(), '3');
  const afterResume = JSON.parse(await fs.readFile(marker, 'utf8'));
  assert.ok(Date.parse(afterResume.updatedAt) > Date.parse(beforeResume.updatedAt), 'resuming a kept pod advances LAST USED');
  assert.deepEqual(afterResume, { ...beforeResume, updatedAt: afterResume.updatedAt });
  assert.deepEqual(listedIds(), [podId, secondId]);
  assert.equal(await fs.readFile(join(pod, 'count.txt'), 'utf8'), '3');
  assert.equal(await fs.readFile(join(source, 'data.csv'), 'utf8'), csv);

  await workspace.restore(snapshot.checkpointId);
  assert.equal(await fs.readFile(join(pod, 'data.csv'), 'utf8'), csv);
  assert.equal(cli(['run', '--runtime', 'srt', '--dir', pod, '-c', 'cat count.txt'], env).stdout, '2');
  assert.deepEqual((await fs.readdir(env.ARTIPOD_PODS)).sort(), [podId, secondId].sort());
});

test('unsupported native mounts fail before creating a pod', async t => {
  const base = await fs.mkdtemp(join(tmpdir(), 'artipod-srt-flags-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const env = { ARTIPOD_PODS: join(base, 'pods') };
  const result = cli(['run', '--runtime', 'srt', '-v', base + ':/work', '-c', 'echo unsafe'], env, { status: 1 });
  assert.match(result.stdout + result.stderr, /single workspace/);
  assert.deepEqual(await fs.readdir(base), []);
});

test('SRT refuses writable paths overlapping the loaded CLI and runtime installations before launch', async t => {
  const { assertSrtWritablePath } = await import('../dist/native/runner.js');
  const { assertSrtSessionPaths } = await import('../dist/native/writable-path.js');
  const fixture = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'artipod-srt-path-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const root = await fs.realpath(repo);
  const native = join(root, 'dist', 'native');
  const sdk = dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime')));
  const alias = join(fixture, 'installed');
  const sibling = join(fixture, 'installed-sibling');
  await fs.symlink(root, alias, 'dir');
  await fs.mkdir(sibling);
  const protectedPaths = [dirname(root), root, native, sdk, dirname(await fs.realpath(process.execPath)), join(alias, 'dist')];
  const caseAlias = join(root, 'DIST', 'NATIVE');
  if (await fs.stat(caseAlias).then(stat => stat.isDirectory(), () => false)) protectedPaths.push(caseAlias);
  for (const path of protectedPaths) await assert.rejects(assertSrtWritablePath(path), /installation/i, path);
  await assert.doesNotReject(assertSrtWritablePath(sibling));
  await assert.rejects(assertSrtSessionPaths(native, sibling), /installation/i);
  await assert.rejects(assertSrtSessionPaths(sibling, native), /installation/i);
  await assert.rejects(assertSrtWritablePath(native, { forNewChild: true }), /installation/i);
  await assert.doesNotReject(assertSrtWritablePath('/', { forNewChild: true }));

  const pods = join(fixture, 'pods');
  // An attempted scratch-volume setup would fail on this nonexistent parent.
  const missingTemp = join(fixture, 'missing-temp');
  const env = { ARTIPOD_PODS: pods, ARTIPOD_SRT_TMPDIR: missingTemp, TMPDIR: missingTemp };
  const result = cli(['run', '--runtime', 'srt', '--dir', native, '-c', 'true'], env, { status: 1 });
  assert.match(result.stdout + result.stderr, /installation/i);
  await assert.rejects(fs.stat(pods), { code: 'ENOENT' });
  await assert.rejects(fs.stat(missingTemp), { code: 'ENOENT' });
});

test('SRT prefers an exact local example alias before and after importing its expanded ref', async t => {
  const volume = await createProtectedVolume();
  t.after(() => volume.close());
  const offline = join(volume.root, 'offline.mjs');
  await fs.writeFile(offline, 'globalThis.fetch = () => { throw new Error("unexpected registry fetch for local ref"); };\n');
  const env = {
    ARTIPOD_PODS: join(volume.root, 'pods'),
    ARTIPOD_STORE: join(volume.root, 'store'),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(offline).href].filter(Boolean).join(' '),
  };
  const source = join(volume.root, 'source');
  await fs.mkdir(source);
  const alias = 'example/report:1';
  const expanded = 'ghcr.io/mieweb/artipod-examples/report:1';
  const run = ['run', '--runtime', 'srt', alias, '-c', 'cat origin'];
  await fs.writeFile(join(source, 'origin'), 'exact alias');
  cli(['import', source, alias], env);
  assert.equal(cli(run, env).stdout, 'exact alias');

  await fs.writeFile(join(source, 'origin'), 'expanded ref');
  cli(['import', source, expanded], env);
  assert.equal(cli(run, env).stdout, 'exact alias');
});

test('SIGTERM cancels a stalled registry fetch and removes the staged native pod', async t => {
  const volume = await createProtectedVolume();
  t.after(() => volume.close());
  const pods = join(volume.root, 'pods');
  // Leave the request unanswered until the CLI signals its own fetch to stop.
  const registry = createServer();
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const ref = `127.0.0.1:${registry.address().port}/pending:1`;
  const request = once(registry, 'request', { signal: AbortSignal.timeout(30_000) });
  const child = spawn(process.execPath, [compiledCli, 'run', '--runtime', 'srt', '--registry', ref, '-c', 'exit 0'], {
    env: { ...process.env, ARTIPOD_PODS: pods, ARTIPOD_STORE: join(volume.root, 'store') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  const exit = once(child, 'close');
  try {
    const [incoming] = await Promise.race([request, exit.then(() => {
      throw new Error('CLI exited before requesting the manifest: ' + diagnostics);
    })]);
    assert.equal(incoming.url, '/v2/pending/manifests/1');
    const staged = await fs.readdir(pods);
    assert.equal(staged.length, 1);
    assert.match(staged[0], /^\.artipod-srt-/);
    assert.ok(child.kill('SIGTERM'));
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      const [code, signal] = await exit;
      assert.ok(signal === 'SIGTERM' || (signal === null && code !== 0), `failed to cancel cleanly (${code}, ${signal}): ${diagnostics}`);
    } finally {
      clearTimeout(forceKill);
    }
    assert.deepEqual(await fs.readdir(pods), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    registry.closeAllConnections();
    await Promise.all([exit, new Promise(resolve => registry.close(resolve))]);
  }
});

test('a consumer without the optional SDK can run just-bash and receives an explicit SRT error', async t => {
  // Copy the publishable CLI and attach only its production dependencies.
  // This tests package resolution without removing anything from the developer's installation.
  const consumer = await fs.mkdtemp(join(tmpdir(), 'artipod-without-srt-'));
  t.after(() => fs.rm(consumer, { recursive: true, force: true }));
  await fs.cp(join(repo, 'dist'), join(consumer, 'dist'), { recursive: true });
  await fs.copyFile(join(repo, 'package.json'), join(consumer, 'package.json'));
  const manifest = JSON.parse(await fs.readFile(join(consumer, 'package.json'), 'utf8'));
  const require = createRequire(import.meta.url);
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    if (manifest.peerDependenciesMeta?.[name]?.optional) continue;
    const candidates = require.resolve.paths(name).map(directory => join(directory, name));
    const installed = (await Promise.all(candidates.map(async path =>
      (await fs.stat(join(path, 'package.json')).catch(() => null)) && path
    ))).find(Boolean);
    assert.ok(installed, `missing production dependency ${name}`);
    const dest = join(consumer, 'node_modules', name);
    await fs.mkdir(dirname(dest), { recursive: true });
    await fs.symlink(installed, dest, 'dir');
  }
  const executable = join(consumer, 'dist/cli.js');
  const env = { ARTIPOD_PODS: join(consumer, 'pods'), ARTIPOD_STORE: join(consumer, 'store') };
  assert.match(cli(['run', '--rm', '-c', 'echo interpreted'], env, { executable }).stdout, /interpreted/);
  const failed = cli(['run', '--runtime', 'srt', '-c', 'echo ran'], env, { executable, status: 1 });
  assert.match(failed.stdout + failed.stderr, /Install the optional @anthropic-ai\/sandbox-runtime/);
  await assert.rejects(fs.stat(env.ARTIPOD_PODS), { code: 'ENOENT' });
});
