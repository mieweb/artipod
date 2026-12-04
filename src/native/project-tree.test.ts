import * as native from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createZenFsPod, type ZenFsPod } from '../realize/zenfs.js';
import { generateBlobKey, isEncryptedBlob } from '../oci/cipher.js';
import { nodePodFs } from '../nodePodFs.js';
import { OciLayoutPodStore } from '../manager/pod-store.js';
import { publishDirectory } from '../server/folder.js';
import { withNativeProjectTree } from './project-tree.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('SRT project tree adapter', () => {
  let pod: ZenFsPod;
  let project: ReturnType<ZenFsPod['createSandbox']>;
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await native.mkdtemp(join(tmpdir(), 'artipod-tree-test-'));
    work = join(scratch, 'work');
    await native.mkdir(work, { mode: 0o700 });
    pod = await createZenFsPod({
      mounts: [
        { name: 'root', path: '/', mode: 'rw', source: { kind: 'backend', backend: 'memory' } },
      ],
    });
    await pod.zfs.promises.mkdir('/project');
    project = pod.createSandbox({ confineTo: '/project' });
  });

  afterEach(async () => {
    project?.dispose();
    pod?.dispose();
    await native.rm(scratch, { recursive: true, force: true });
  });

  it('delivers binary edits, moves, deletes and file/directory changes after a nonzero exit', async () => {
    const fs = project.zfs.promises;
    const binary = Buffer.from([0, 127, 128, 255]);
    await fs.writeFile('/bytes', binary);
    await fs.mkdir('/old-dir');
    await fs.writeFile('/old-dir/child', 'will be deleted');
    await fs.writeFile('/old-file', 'will become a directory');
    await fs.writeFile('/untouched', 'keep');
    const writer = vi.spyOn(fs, 'writeFile');
    const run = vi.fn(async (dir: string) => {
      expect(await native.readFile(join(dir, 'bytes'))).toEqual(binary);
      await native.rename(join(dir, 'bytes'), join(dir, 'moved'));
      await native.appendFile(join(dir, 'moved'), Buffer.from([128]));
      await native.rm(join(dir, 'old-dir'), { recursive: true });
      await native.writeFile(join(dir, 'old-dir'), 'file');
      await native.unlink(join(dir, 'old-file'));
      await native.mkdir(join(dir, 'old-file'));
      await native.writeFile(join(dir, 'old-file', 'résumé.txt'), 'child');
      return { exitCode: 2 };
    });
    await expect(withNativeProjectTree(project.zfs, work, run)).resolves.toEqual({ exitCode: 2 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await fs.readFile('/old-dir', 'utf8')).toBe('file');
    expect(Buffer.from(await fs.readFile('/moved'))).toEqual(Buffer.from([0, 127, 128, 255, 128]));
    expect(await fs.readFile('/old-file/résumé.txt', 'utf8')).toBe('child');
    await expect(fs.lstat('/bytes')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(writer.mock.calls.map(([path]) => path)).not.toContain('/untouched');
  });

  it('leaves the project untouched if the command lifecycle rejects', async () => {
    const fs = project.zfs.promises;
    await fs.writeFile('/note', 'original');
    const run = async () => {
      await native.writeFile(join(work, 'note'), 'unsaved');
      throw new Error('command interrupted');
    };
    await expect(withNativeProjectTree(project.zfs, work, run)).rejects.toThrow('interrupted');
    expect(await fs.readFile('/note', 'utf8')).toBe('original');
  });

  it('cancels after a command finishes and before importing its tree', async () => {
    const cancel = new AbortController();
    const run = async () => {
      await native.writeFile(join(work, 'note'), 'unsaved');
      cancel.abort(new Error('turn cancelled'));
    };
    await expect(
      withNativeProjectTree(project.zfs, work, run, { signal: cancel.signal }),
    ).rejects.toThrow('turn cancelled');
    expect(await project.zfs.promises.readdir('/')).toEqual([]);
  });

  it.each(['symlink', 'hardlink', 'whiteout', 'metadata'] as const)(
    'validates the whole output before applying edits when it contains a %s',
    async (invalid) => {
      const fs = project.zfs.promises;
      await fs.writeFile('/original', 'before');
      const outside = join(scratch, 'outside');
      await native.writeFile(outside, 'private');
      const run = async () => {
        await native.writeFile(join(work, 'original'), 'after');
        await native.writeFile(join(work, 'valid'), 'new');
        if (invalid === 'symlink') await native.symlink(outside, join(work, 'link'));
        if (invalid === 'hardlink') await native.link(outside, join(work, 'linked'));
        if (invalid === 'whiteout') await native.writeFile(join(work, '.wh.original'), '');
        if (invalid === 'metadata') await native.mkdir(join(work, '.artipod'));
      };
      await expect(withNativeProjectTree(project.zfs, work, run)).rejects.toThrow();
      expect(await fs.readFile('/original', 'utf8')).toBe('before');
      expect(await fs.readdir('/')).toEqual(['original']);
    },
  );

  it('checks staging limits and refuses nonempty work directories before dispatch', async () => {
    const run = vi.fn();
    await project.zfs.promises.writeFile('/large', '12345');
    await expect(withNativeProjectTree(project.zfs, work, run, { maxBytes: 4 })).rejects.toThrow(
      'byte limit',
    );
    await native.writeFile(join(work, 'old'), 'private');
    await expect(withNativeProjectTree(project.zfs, work, run)).rejects.toThrow('must be empty');
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { limits: { maxBytes: 4 }, match: 'byte limit' },
    { limits: { maxEntries: 1 }, match: 'entry limit' },
  ])('bounds native output before importing any part of it ($match)', async ({ limits, match }) => {
    const run = async () => {
      await native.writeFile(join(work, 'a'), 'a');
      await native.writeFile(join(work, 'b'), '12345');
    };
    await expect(withNativeProjectTree(project.zfs, work, run, limits)).rejects.toThrow(match);
    expect(await project.zfs.promises.readdir('/')).toEqual([]);
  });

  it('rejects native filenames that cannot round-trip through the UTF-8 project tree', async () => {
    const rawName = Buffer.concat([Buffer.from(work + '/'), Buffer.from([0xff])]);
    await expect(withNativeProjectTree(project.zfs, work, async () => {
      await native.writeFile(rawName, 'data');
    })).rejects.toThrow();
    expect(await project.zfs.promises.readdir('/')).toEqual([]);
  });

  it('rejects symlinks in the virtual input without executing the callback', async () => {
    await pod.zfs.promises.writeFile('/outside', 'private');
    await project.zfs.promises.symlink('/outside', '/link');
    const run = vi.fn();
    await expect(withNativeProjectTree(project.zfs, work, run)).rejects.toThrow(
      'Unsupported project entry',
    );
    expect(run).not.toHaveBeenCalled();
    expect(await native.readdir(work)).toEqual([]);
  });
});

it('pushes edits to a lazy encrypted project ref for the next turn', async () => {
  const scratch = await native.mkdtemp(join(tmpdir(), 'artipod-native-ref-'));
  const storeDirectory = join(scratch, 'store');
  const remote = new OciLayoutPodStore(nodePodFs(), storeDirectory);
  remote.enableEncryption(await generateBlobKey());
  const ref = 'projects/native-shell:_live';
  const work = join(scratch, 'checkout');
  let pod: ZenFsPod | undefined;
  try {
    await native.mkdir(work, { mode: 0o700 });
    await remote.init();
    const initial = join(scratch, 'initial');
    await native.mkdir(initial);
    await native.writeFile(join(initial, 'input'), 'shared input');
    await publishDirectory(remote, initial, ref, { actor: 'fixture' });
    const open = (actor: string) =>
      createZenFsPod(
        {
          mounts: [
            { name: 'root', path: '/', mode: 'rw', source: { kind: 'backend', backend: 'memory' } },
          ],
        },
        {
          sync: { remote, actor, basis: { ref, at: '/project' }, autoPush: false },
          hydration: { policy: { default: 'lazy' }, onDemand: 'fetch' },
        },
      );
    pod = await open('agent');
    const confined = pod.createSandbox({ confineTo: '/project' });
    await withNativeProjectTree(confined.zfs, work, async (dir) => {
      expect(await native.readFile(join(dir, 'input'), 'utf8')).toBe('shared input');
      await native.rename(join(dir, 'input'), join(dir, 'output'));
      await native.appendFile(join(dir, 'output'), ' updated');
    });
    expect(await pod.pushBasis()).not.toBeNull();
    const blobs = join(storeDirectory, 'blobs', 'sha256');
    const contentNames = (await native.readdir(blobs)).filter((name) => !name.endsWith('.alias'));
    expect(contentNames.length).toBeGreaterThan(0);
    for (const name of contentNames) expect(isEncryptedBlob(await native.readFile(join(blobs, name)))).toBe(true);

    confined.dispose();
    pod.dispose();

    pod = await open('next-turn');
    expect(await pod.zfs.promises.readdir('/project')).toEqual(['output']);
    expect(await pod.zfs.promises.readFile('/project/output', 'utf8')).toBe('shared input updated');
  } finally {
    pod?.dispose();
    await native.rm(scratch, { recursive: true, force: true });
  }
});
