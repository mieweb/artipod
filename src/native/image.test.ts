import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configure, fs as zfs, InMemory, umount } from '@zenfs/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '../oci/digest.js';
import { OciStore } from '../oci/store.js';
import { indexTar } from '../oci/tar.js';
import { makeTar, type TarSpec } from '../oci/test-fixtures.js';
import { materializeNativeImage } from './image.js';

describe('native OCI image', () => {
  let root: string;
  let store: OciStore;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'artipod-native-image-'));
    await configure({ mounts: { '/': InMemory } });
    store = new OciStore(zfs);
    await store.init();
  });
  afterEach(async () => {
    umount('/');
    await fs.rm(root, { recursive: true, force: true });
  });
  async function image(...layers: TarSpec[][]) {
    const ids = [];
    for (const layer of layers) {
      const bytes = makeTar(layer);
      const id = await sha256(bytes);
      await store.putUncompressed(id, bytes);
      await store.putLayerIndex(id, indexTar(bytes));
      ids.push(id);
    }
    const config = await store.putBlob(Buffer.from(JSON.stringify({ rootfs: { diff_ids: ids } })));
    return store.putBlob(Buffer.from(JSON.stringify({ config: { digest: config }, layers: ids.map(digest => ({ digest })) })));
  }

  it('merges layers, honors whiteouts regardless of tar order, and preserves links and executable bits', async () => {
    const digest = await image([
      { path: 'etc/motd', content: 'old' }, { path: 'etc/old', content: 'gone' },
      { path: 'bin/tool', content: 'old version', mode: 0o4755 },
      { path: 'bin/old-tool', type: 'hardlink', linkTarget: 'bin/tool' },
      { path: 'bin/keep-old', type: 'hardlink', linkTarget: 'bin/old-tool' },
    ], [
      { path: 'etc/motd', content: 'new' }, { path: 'etc/.wh..wh..opq' },
      { path: 'bin/tool', content: 'new version', mode: 0o755 },
      { path: 'demo/nested/run', type: 'symlink', linkTarget: '/bin/tool' },
      { path: 'bin/removed', content: 'reintroduced' }, { path: 'bin/.wh.removed' },
    ]);
    await expect(materializeNativeImage(store, digest, root, '/image')).resolves.toEqual({ at: '/image', files: 6 });
    expect(await fs.readdir(join(root, 'image/etc'))).toEqual(['motd']);
    expect(await fs.readFile(join(root, 'image/etc/motd'), 'utf8')).toBe('new');
    expect(await fs.readlink(join(root, 'image/demo/nested/run'))).toBe('../../bin/tool');
    expect(await fs.readFile(join(root, 'image/demo/nested/run'), 'utf8')).toBe('new version');
    expect(await fs.readFile(join(root, 'image/bin/old-tool'), 'utf8')).toBe('old version');
    const old = await fs.stat(join(root, 'image/bin/old-tool'));
    expect(old.ino).toBe((await fs.stat(join(root, 'image/bin/keep-old'))).ino);
    expect(old.mode & 0o7777).toBe(0o755);
    expect(await fs.readdir(root)).toEqual(['image']);
  });

  it.each<[string, TarSpec[]]>([
    ['traversal', [{ path: 'sub/../escape', content: 'unsafe' }]],
    ['reserved metadata', [{ path: '.ARTIPOD/file', content: 'unsafe' }]],
    ['metadata whiteout', [{ path: '.wh..artipod' }]],
    ['metadata link target', [{ path: 'alias', type: 'symlink', linkTarget: '/.artipod/keys' }]],
    ['upward link', [{ path: 'a/b/link', type: 'symlink', linkTarget: '../../../outside' }]],
    ['link parent', [{ path: 'dir', type: 'symlink', linkTarget: 'elsewhere' }, { path: 'dir/child', content: 'unsafe' }]],
    ['hardlink to symlink', [{ path: 'alias', type: 'symlink', linkTarget: 'file' }, { path: 'hard', type: 'hardlink', linkTarget: 'alias' }]],
    ['cyclic hardlinks', [{ path: 'a', type: 'hardlink', linkTarget: 'b' }, { path: 'b', type: 'hardlink', linkTarget: 'a' }]],
  ])('rejects %s before writing workspace files', async (_case, specs) => {
    await fs.mkdir(join(root, '.artipod'));
    await fs.writeFile(join(root, '.artipod', 'keys'), 'trusted');
    await expect(materializeNativeImage(store, await image([{ path: 'first', content: 'valid' }, ...specs]), root, '/')).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual(['.artipod']);
    expect(await fs.readFile(join(root, '.artipod', 'keys'), 'utf8')).toBe('trusted');
  });

  it('replaces an implicit lower directory with a file from a later layer', async () => {
    const digest = await image([{ path: 'a/b/old', content: 'gone' }], [{ path: 'a', content: 'replacement' }]);
    expect(await materializeNativeImage(store, digest, root, '/')).toEqual({ at: '/', files: 1 });
    expect(await fs.readFile(join(root, 'a'), 'utf8')).toBe('replacement');
  });

  it.each(['file', 'symlink', 'hardlink'] as const)('keeps lower descendants deleted after an intermediate %s is replaced by a directory', async type => {
    const digest = await image([
      { path: 'a/b/old', content: 'lower inode' },
      { path: 'surviving-link', type: 'hardlink', linkTarget: 'a/b/old' },
      { path: 'other', content: 'replacement target' },
    ], [{ path: 'a', type, linkTarget: 'other' }], [
      { path: 'a', type: 'dir' }, ...(type === 'file' ? [] : [{ path: 'a/b/new', content: 'fresh' }]),
    ]);
    await materializeNativeImage(store, digest, root, '/');
    if (type === 'file') expect(await fs.readdir(join(root, 'a'))).toEqual([]);
    else expect(await fs.readdir(join(root, 'a/b'))).toEqual(['new']);
    expect(await fs.readFile(join(root, 'surviving-link'), 'utf8')).toBe('lower inode');
  });

  it('rejects populated and redirected workspaces', async () => {
    const digest = await image([{ path: 'file', content: 'data' }]);
    await fs.writeFile(join(root, 'file'), 'existing');
    await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/fresh workspace/);
    expect(await fs.readFile(join(root, 'file'), 'utf8')).toBe('existing');
    await fs.unlink(join(root, 'file'));
    await fs.symlink(tmpdir(), join(root, '.artipod'));
    await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/fresh workspace/);
  });

  it('refuses images with missing layer indexes in their config', async () => {
    const config = await store.putBlob(Buffer.from(JSON.stringify({})));
    const digest = await store.putBlob(Buffer.from(JSON.stringify({ config: { digest: config }, layers: [{}] })));
    await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/layer count/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('removes partially materialized files when cancelled', async () => {
    const digest = await image([{ path: 'first', content: 'data' }, { path: 'second', content: 'next' }]);
    await fs.mkdir(join(root, '.artipod'));
    const controller = new AbortController();
    const check = controller.signal.throwIfAborted.bind(controller.signal);
    vi.spyOn(controller.signal, 'throwIfAborted').mockImplementation(() => {
      if (existsSync(join(root, 'first'))) controller.abort(new Error('cancelled during extraction'));
      check();
    });
    await expect(materializeNativeImage(store, digest, root, '/', controller.signal)).rejects.toThrow(/cancelled during extraction/);
    expect(await fs.readdir(root)).toEqual(['.artipod']);
  });

  it('checks filesystem-equivalent names on the destination volume', async () => {
    const digest = await image([{ path: 'dir/a', content: 'first' }, { path: 'DIR/b', content: 'second' }]);
    await fs.mkdir(join(root, 'alias-probe'));
    const foldsCase = await fs.lstat(join(root, 'ALIAS-PROBE')).then(() => true, () => false);
    await fs.rmdir(join(root, 'alias-probe'));
    if (foldsCase) {
      await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/equivalent paths/);
      expect(await fs.readdir(root)).toEqual([]);
    } else {
      await expect(materializeNativeImage(store, digest, root, '/')).resolves.toEqual({ at: '/', files: 2 });
    }
  });
});
