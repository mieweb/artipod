import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { assertProtectedDirectory, createProtectedVolume, removeSessionTree } from './volume.js';

const exec = promisify(execFile);

it('rejects symlink aliases before using storage', async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'artipod-volume-test-'));
  try {
    await fs.mkdir(join(base, 'directory'));
    const alias = join(base, 'alias');
    await fs.symlink(join(base, 'directory'), alias);
    await expect(assertProtectedDirectory(alias)).rejects.toThrow('canonical directory');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'darwin')('writes native files on an encrypted disk image and detaches it', async () => {
  const volume = await createProtectedVolume();
  const mount = dirname(volume.root);
  const session = dirname(mount);
  try {
    const { stdout } = await exec('/usr/bin/hdiutil', ['info', '-plist']);
    const images = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'images', 'json', '-o', '-', '--', '-'],
      { input: stdout, encoding: 'utf8' })) as Record<string, unknown>[];
    const attached = images.find(image => image['image-path'] === join(session, 'volume.sparseimage'));
    expect(attached?.['image-encrypted']).toBe(true);
    await assertProtectedDirectory(volume.root, { includeNestedMounts: true });
    expect((await fs.stat(mount)).dev).not.toBe((await fs.stat(session)).dev);
    const file = join(volume.root, 'private.csv');
    await fs.writeFile(file, 'synthetic content');
    expect(await fs.readFile(file, 'utf8')).toBe('synthetic content');
  } finally {
    await volume.close();
  }
  await expect(fs.stat(session)).rejects.toMatchObject({ code: 'ENOENT' });
  await volume.close();
}, 60_000);

it.runIf(process.platform === 'linux')('refuses kernel pseudo-filesystems as writable backing', async () => {
  await expect(assertProtectedDirectory('/proc')).rejects.toThrow('verified protected storage');
});

it.runIf(process.platform === 'darwin' || process.platform === 'linux')('cleans inaccessible directories while preserving outside links and permissions', async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'artipod-cleanup-test-'));
  const tree = join(base, 'session');
  const nested = join(tree, 'locked');
  const outside = join(base, 'outside');
  try {
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(outside);
    const guard = join(outside, 'guard');
    await fs.writeFile(guard, 'preserve', { mode: 0o400 });
    await fs.link(guard, join(nested, 'hardlink'));
    await fs.symlink(outside, join(nested, 'symlink'));
    await fs.chmod(nested, 0);
    await fs.chmod(tree, 0o500);
    await removeSessionTree(tree);
    await removeSessionTree(tree);
    await expect(fs.stat(tree)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(guard, 'utf8')).toBe('preserve');
    expect((await fs.stat(guard)).mode & 0o777).toBe(0o400);
  } finally {
    await removeSessionTree(base);
  }
});
