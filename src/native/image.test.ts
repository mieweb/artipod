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

  it('applies .. after following a directory symlink and preserves in-image link targets', async () => {
    const digest = await image([
      { path: 'catalog/note', content: 'catalog' },
      { path: 'data/current/note', content: 'current' },
      { path: 'data/current/parts', type: 'dir' },
      { path: 'catalog/source', type: 'symlink', linkTarget: '/data/current/parts' },
      { path: 'catalog/selected', type: 'symlink', linkTarget: 'source/../note' },
      { path: 'catalog/absolute', type: 'symlink', linkTarget: '/catalog/source/../note' },
      { path: 'catalog/plain', type: 'symlink', linkTarget: '../data/current/parts/../note' },
      { path: 'catalog/dangling', type: 'symlink', linkTarget: 'missing/../note' },
    ]);
    await materializeNativeImage(store, digest, root, '/image');
    const catalog = join(root, 'image/catalog');
    for (const name of ['selected', 'absolute', 'plain']) expect(await fs.readFile(join(catalog, name), 'utf8')).toBe('current');
    expect(await fs.readlink(join(catalog, 'selected'))).toBe('source/../note');
    expect(await fs.readlink(join(catalog, 'absolute'))).toBe('../catalog/source/../note');
    expect(await fs.readlink(join(catalog, 'plain'))).toBe('../data/current/parts/../note');
    await expect(fs.stat(join(catalog, 'dangling'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each<[string, TarSpec[]]>([
    ['traversal', [{ path: 'sub/../escape', content: 'unsafe' }]],
    ['reserved metadata', [{ path: '.ARTIPOD/file', content: 'unsafe' }]],
    ['metadata whiteout', [{ path: '.wh..artipod' }]],
    ['metadata link target', [{ path: 'alias', type: 'symlink', linkTarget: '/.artipod/keys' }]],
    ['upward link', [{ path: 'a/b/link', type: 'symlink', linkTarget: '../../../outside' }]],
    ['upward step at the resolved image root', [{ path: 'top', type: 'symlink', linkTarget: '/' }, { path: 'ref', type: 'symlink', linkTarget: 'top/../unused' }]],
    ['cyclic symlinks', [{ path: 'first-link', type: 'symlink', linkTarget: 'second-link' }, { path: 'second-link', type: 'symlink', linkTarget: 'first-link' }]],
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

  it('binds hardlinks to the target inode visible at that tar entry, including chains', async () => {
    const digest = await image([{ path: 'target', content: 'old', mode: 0o640 }], [
      { path: 'before', type: 'hardlink', linkTarget: 'target' },
      { path: 'chain', type: 'hardlink', linkTarget: 'before' },
      { path: 'target', content: 'new', mode: 0o755 },
      { path: 'after', type: 'hardlink', linkTarget: 'target' },
    ]);
    await materializeNativeImage(store, digest, root, '/');
    const old = await fs.stat(join(root, 'before'));
    const current = await fs.stat(join(root, 'target'));
    expect(old.ino).not.toBe(current.ino);
    expect(old.ino).toBe((await fs.stat(join(root, 'chain'))).ino);
    expect(current.ino).toBe((await fs.stat(join(root, 'after'))).ino);
    expect(old.mode & 0o777).toBe(0o640);
    expect(current.mode & 0o777).toBe(0o755);
    expect(await fs.readFile(join(root, 'chain'), 'utf8')).toBe('old');
    expect(await fs.readFile(join(root, 'after'), 'utf8')).toBe('new');
  });

  it.each(['dir/.wh.target', 'dir/.wh..wh..opq'])('applies %s before binding a same-layer forward link chain', async marker => {
    const digest = await image([{ path: 'dir/target', content: 'old' }], [
      { path: 'first', type: 'hardlink', linkTarget: 'second' },
      { path: 'second', type: 'hardlink', linkTarget: 'dir/target' },
      { path: 'dir/target', content: 'new' }, { path: marker },
    ], [{ path: 'dir/.wh.target' }]);
    await materializeNativeImage(store, digest, root, '/');
    expect(await fs.readFile(join(root, 'first'), 'utf8')).toBe('new');
    expect((await fs.stat(join(root, 'first'))).ino).toBe((await fs.stat(join(root, 'second'))).ino);
    await expect(fs.stat(join(root, 'dir/target'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('binds surviving aliases before an implied ancestor changes type, and rejects later links into the removed subtree', async () => {
    const base: TarSpec[] = [{ path: 'a/b/old', content: 'old' }];
    const link: TarSpec = { path: 'keep', type: 'hardlink', linkTarget: 'a/b/old' };
    const replacement: TarSpec = { path: 'a', content: 'new' };
    const wrongOrder = await image(base, [replacement, link]);
    await expect(materializeNativeImage(store, wrongOrder, root, '/')).rejects.toThrow(/Invalid image hardlink target/);
    expect(await fs.readdir(root)).toEqual([]);
    const rightOrder = await image(base, [link, replacement]);
    await materializeNativeImage(store, rightOrder, root, '/');
    expect(await fs.readFile(join(root, 'keep'), 'utf8')).toBe('old');
    expect(await fs.readFile(join(root, 'a'), 'utf8')).toBe('new');
  });

  it('allows a later tar entry to replace a directory implied earlier in the same layer', async () => {
    const stale = await image([
      { path: 'a/b', content: 'child' }, { path: 'a', content: 'replacement' },
      { path: 'saved', type: 'hardlink', linkTarget: 'a/b' },
    ]);
    await expect(materializeNativeImage(store, stale, root, '/')).rejects.toThrow(/Invalid image hardlink target/);
    const digest = await image([
      { path: 'a/b', content: 'child' },
      { path: 'saved', type: 'hardlink', linkTarget: 'a/b' },
      { path: 'a', content: 'replacement' },
    ]);
    await materializeNativeImage(store, digest, root, '/');
    expect(await fs.readFile(join(root, 'a'), 'utf8')).toBe('replacement');
    expect(await fs.readFile(join(root, 'saved'), 'utf8')).toBe('child');
  });

  it('refuses to bind a forward link from another layer after an explicit whiteout', async () => {
    const digest = await image([{ path: 'target', content: 'old' }], [
      { path: 'alias', type: 'hardlink', linkTarget: 'target' }, { path: '.wh.target' },
    ], [{ path: 'target', content: 'new' }]);
    await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/Invalid image hardlink target/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('replaces an implicit lower directory with a file from a later layer', async () => {
    const digest = await image([{ path: 'a/b/old', content: 'gone' }], [{ path: 'a', content: 'replacement' }]);
    expect(await materializeNativeImage(store, digest, root, '/')).toEqual({ at: '/', files: 1 });
    expect(await fs.readFile(join(root, 'a'), 'utf8')).toBe('replacement');
  });

  it.each([['character device', '3'], ['block device', '4'], ['FIFO', '6'], ['unknown type', 'Z']])(
    'rejects an upper %s replacement even when the cached layer index omits it',
    async (_type, typeflag) => {
      const digest = await image([{ path: 'record', content: 'obsolete' }], [{ path: 'record', typeflag }]);
      await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/Unsupported tar entry.*\/record/);
      expect(await fs.readdir(root)).toEqual([]);
    },
  );

  it('rejects a PAX sparse replacement that records the original name separately', async () => {
    const digest = await image([{ path: 'record', content: 'obsolete' }], [
      { path: 'PaxHeader', typeflag: 'x', content: '26 GNU.sparse.name=record\n' },
      { path: 'GNUSparseFile.0/record' },
    ]);
    await expect(materializeNativeImage(store, digest, root, '/')).rejects.toThrow(/Unsupported sparse tar entry/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('honors the PAX payload size when locating the next replacement header', async () => {
    const digest = await image([{ path: 'record', content: 'old' }], [
      { path: 'PaxHeader', typeflag: 'x', content: '12 size=512\n' },
      { path: 'padding', headerSize: 0, content: '\0'.repeat(512) },
      { path: 'record', content: 'new' },
    ]);
    await materializeNativeImage(store, digest, root, '/');
    expect((await fs.stat(join(root, 'padding'))).size).toBe(512);
    expect(await fs.readFile(join(root, 'record'), 'utf8')).toBe('new');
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
