import * as fs from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Digest } from '../oci/digest.js';
import { createNativeWorkspaceFs } from '../oci/node-workspace.js';
import { loadImageLayers, type ImageManifest } from '../oci/pull.js';
import type { OciStore } from '../oci/store.js';
import { indexTar, whiteoutTarget, type LayerEntry } from '../oci/tar.js';

type ImageEntry = LayerEntry & { layer: number; source?: ImageEntry };

function checkPath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0') ||
      (path !== '/' && path.split('/').slice(1).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.artipod'))) {
    throw new Error(`Invalid native image path: ${path}`);
  }
}

/** Validate against the final image tree, preserving the kernel's component-by-component lookup. */
function nativeLinkTarget(path: string, target: string, entries: Map<string, ImageEntry>, visit: (name: string) => void): string {
  let linksFollowed = 0;
  function walk(parent: string, link: string): string {
    if (!link || link.includes('\0')) throw new Error(`Invalid native image link: ${path}`);
    if (++linksFollowed > 40) throw new Error(`Too many symbolic links in image target: ${path}`);
    let current = link.startsWith('/') ? '/' : parent;
    for (const component of link.split('/')) {
      if (!component || component === '.') continue;
      if (component === '..') {
        if (current === '/') throw new Error(`Image link escapes its workspace: ${path}`);
        current = posix.dirname(current);
      } else {
        const next = current === '/' ? '/' + component : current + '/' + component;
        checkPath(next);
        visit(next);
        const entry = entries.get(next);
        current = entry?.type === 'symlink' ? walk(current, entry.linkTarget ?? '') : next;
      }
    }
    return current;
  }
  const parent = posix.dirname(path);
  walk(parent, target);
  if (!target.startsWith('/')) return target;
  // Rebase only the leading slash. Collapsing an interior name/.. would
  // change its meaning when that name is a symlink or is missing.
  const toRoot = posix.relative(parent, '/');
  const fromRoot = target.replace(/^\/+/, '');
  return (toRoot ? `${toRoot}/${fromRoot}` : fromRoot) || '.';
}

/** Apply whiteouts to the lower view, then process additions in tar order.
 * Hardlinks capture an entry object so later path replacements can't retarget them. */
function nativeImageView(layers: LayerEntry[][]): Map<string, ImageEntry> {
  const live = new Map<string, ImageEntry>();
  function removeChildren(directory: string) {
    if (directory === '/') { live.clear(); return; }
    if (live.get(directory)?.type !== 'dir') return;
    const prefix = directory + '/';
    for (const path of live.keys()) if (path.startsWith(prefix)) live.delete(path);
  }
  layers.forEach((layer, index) => {
    const unapplied = new Map<string, ImageEntry>();
    const names = new Set<string>();
    for (const entry of layer) {
      checkPath(entry.path);
      if (entry.path === '/' || names.has(entry.path)) throw new Error(`Duplicate or invalid image entry: ${entry.path}`);
      names.add(entry.path);
      const marker = whiteoutTarget(entry.path);
      if (!marker) {
        if (!Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777) throw new Error(`Invalid image mode: ${entry.path}`);
        unapplied.set(entry.path, { ...entry, layer: index, source: undefined });
      } else if (marker.kind === 'opaque') {
        removeChildren(marker.dir);
      } else {
        if (marker.target === '/') throw new Error('Invalid image whiteout at the root');
        checkPath(marker.target);
        removeChildren(marker.target);
        live.delete(marker.target);
      }
    }
    const tarEntries = [...unapplied.values()];
    for (const entry of tarEntries) {
      unapplied.delete(entry.path);
      // Index implicit directories too: replacing one removes its descendants
      // at this precise point in the archive. Never traverse an archive link.
      for (let parent = posix.dirname(entry.path); parent !== '/'; parent = posix.dirname(parent)) {
        const existing = live.get(parent);
        if (existing && existing.type !== 'dir') {
          throw new Error(`Image parent is not a directory: ${parent}`);
        }
        if (!existing) {
          live.set(parent, { path: parent, type: 'dir', layer: index, mode: 0o700, size: 0, offset: 0, mtimeMs: 0 });
        }
      }
      if (entry.type === 'hardlink') {
        const target = entry.linkTarget ?? '';
        checkPath(target);
        // A missing name may be a forward reference to another entry of this
        // tar. A currently visible name takes precedence over its future value.
        const source = live.get(target) ?? unapplied.get(target);
        if (target === entry.path || !source || (source.type !== 'file' && source.type !== 'hardlink')) {
          throw new Error(`Invalid image hardlink target: ${entry.path} -> ${target}`);
        }
        entry.source = source;
      }
      if (entry.type !== 'dir') removeChildren(entry.path);
      live.set(entry.path, entry);
    }
    // Resolve forward chains after this tar is complete. Path compression
    // makes long chains linear and keeps the original file alive across layers.
    for (const entry of tarEntries) {
      if (entry.type !== 'hardlink') continue;
      let source = entry;
      const chain = new Set<ImageEntry>();
      while (source.type === 'hardlink') {
        if (!source.source || chain.has(source)) throw new Error(`Cyclic image hardlink: ${source.path}`);
        chain.add(source);
        source = source.source;
      }
      for (const link of chain) link.source = source;
    }
  });
  return live;
}

/** The caller exclusively owns a fresh native workspace on its protected volume. */
export async function materializeNativeImage(store: OciStore, digest: Digest, root: string, at: string, signal?: AbortSignal): Promise<{ at: string; files: number }> {
  signal?.throwIfAborted();
  checkPath(at);
  const workspace = await fs.lstat(root);
  if (!workspace.isDirectory()) throw new Error('Native image requires a real workspace directory');
  const existing = await fs.readdir(root, { withFileTypes: true });
  if (existing.some(entry => entry.name !== '.artipod' || !entry.isDirectory())) throw new Error('Native image requires a fresh workspace');
  const manifest = JSON.parse(new TextDecoder().decode(await store.getBlob(digest))) as ImageManifest;
  // v1 indexes omit special nodes. Reject them from the actual tar before
  // merging layers, so an unsupported replacement cannot reveal an old file.
  const { layers, layerBytes } = await loadImageLayers(store, digest, signal, tar => indexTar(tar, { rejectUnsupportedTypes: true }));
  signal?.throwIfAborted();
  if (!Array.isArray(manifest.layers) || manifest.layers.length !== layers.length) {
    throw new Error('Image layer count does not match its config');
  }
  const entries = nativeImageView(layers);
  const directories = new Set<string>();
  const sources = new Map<string, ImageEntry>();
  const symlinks = new Map<string, string>();
  const targetNames = new Set<string>();
  function addAncestors(names: Set<string>, path: string) {
    while (path !== '/' && !names.has(path)) {
      names.add(path);
      path = posix.dirname(path);
    }
  }
  addAncestors(directories, at);
  for (const [path, entry] of entries) {
    const name = posix.join(at, path);
    addAncestors(directories, entry.type === 'dir' ? name : posix.dirname(name));
    if (entry.type === 'symlink') {
      const target = nativeLinkTarget(path, entry.linkTarget ?? '', entries,
        visited => addAncestors(targetNames, posix.join(at, visited)));
      symlinks.set(name, target);
    } else if (entry.type === 'file' || entry.type === 'hardlink') {
      const source = entry.source ?? entry;
      if (![source.offset, source.size].every(n => Number.isSafeInteger(n) && n >= 0) ||
          source.offset + source.size > layerBytes[source.layer].length) throw new Error(`Invalid image file range: ${path}`);
      sources.set(name, source);
    } else if (entry.type !== 'dir') throw new Error(`Unsupported image entry: ${path}`);
  }
  for (const directory of directories) {
    if (sources.has(directory) || symlinks.has(directory)) throw new Error(`Image parent is not a directory: ${directory}`);
  }

  const metadata = join(root, '.artipod');
  const temporaryMetadata = existing.length === 0;
  if (temporaryMetadata) await fs.mkdir(metadata, { mode: 0o700 });
  const topLevel = new Set<string>();
  const createdDirectories: string[] = [];
  function recordCreated(name: string) {
    if (posix.dirname(name) === '/') topLevel.add(join(root, name));
  }
  try {
    // The shared snapshot preflight probes aliases on this particular volume,
    // including Unicode equivalences and names colliding with reserved metadata.
    const names = new Set([...directories, ...sources.keys(), ...symlinks.keys(), ...targetNames]);
    await createNativeWorkspaceFs(root).validateSnapshotPaths!([...names]);
    for (const directory of [...directories].sort((a, b) => a.length - b.length)) {
      signal?.throwIfAborted();
      const dest = join(root, directory);
      await fs.mkdir(dest, { mode: 0o700 });
      recordCreated(directory);
      createdDirectories.push(dest);
    }
    const firstName = new Map<string, string>();
    for (const [name, source] of sources) {
      signal?.throwIfAborted();
      const dest = join(root, name);
      const inode = `${source.layer}:${source.path}`;
      const previous = firstName.get(inode);
      if (previous) {
        await fs.link(previous, dest);
        recordCreated(name);
      } else {
        const handle = await fs.open(dest, 'wx', 0o600);
        recordCreated(name);
        try {
          await handle.writeFile(layerBytes[source.layer].subarray(source.offset, source.offset + source.size), { signal });
          await handle.chmod(source.mode & 0o777);
        } finally { await handle.close(); }
        firstName.set(inode, dest);
      }
    }
    // All writes through directory paths finish before any archive symlink exists.
    for (const [name, target] of symlinks) {
      signal?.throwIfAborted();
      await fs.symlink(target, join(root, name));
      recordCreated(name);
    }
    for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
      signal?.throwIfAborted();
      const imageName = '/' + posix.relative(at, directory);
      const entry = entries.get(imageName);
      if (entry?.type === 'dir') await fs.chmod(join(root, directory), entry.mode & 0o777);
    }
    signal?.throwIfAborted();
    return { at, files: sources.size + symlinks.size };
  } catch (error) {
    for (const directory of createdDirectories) await fs.chmod(directory, 0o700);
    for (const created of topLevel) await fs.rm(created, { recursive: true, force: true });
    throw error;
  } finally {
    if (temporaryMetadata) await fs.rmdir(metadata);
  }
}
