// Exercise the built CLI on a real protected filesystem with SRT installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

  await fs.appendFile(join(pod, 'data.csv'), 'Carol,host edit\n');
  const resumed = cli(['run', '--runtime', 'srt', '-it', podId.slice(0, 8)], env, { input: command + '\nexit\n' });
  assert.equal(resumed.stdout.trim(), '3');
  assert.equal(await fs.readFile(join(pod, 'count.txt'), 'utf8'), '3');
  assert.equal(await fs.readFile(join(source, 'data.csv'), 'utf8'), csv);

  await workspace.restore(snapshot.checkpointId);
  assert.equal(await fs.readFile(join(pod, 'data.csv'), 'utf8'), csv);
  assert.equal(cli(['run', '--runtime', 'srt', '--dir', pod, '-c', 'cat count.txt'], env).stdout, '2');
  assert.deepEqual(await fs.readdir(env.ARTIPOD_PODS), [podId]);
});

test('unsupported native mounts fail before creating a pod', async t => {
  const base = await fs.mkdtemp(join(tmpdir(), 'artipod-srt-flags-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const env = { ARTIPOD_PODS: join(base, 'pods') };
  const result = cli(['run', '--runtime', 'srt', '-v', base + ':/work', '-c', 'echo unsafe'], env, { status: 1 });
  assert.match(result.stdout + result.stderr, /single workspace/);
  assert.deepEqual(await fs.readdir(base), []);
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
