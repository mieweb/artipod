import * as fs from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Digest } from '../oci/digest.js';
import { createNativeWorkspaceFs } from '../oci/node-workspace.js';
import { loadImageLayers, type ImageManifest } from '../oci/pull.js';
import type { OciStore } from '../oci/store.js';
import { whiteoutPathFor, whiteoutTarget, type LayerEntry } from '../oci/tar.js';
import { mergeLayerEntries } from '../oci/view.js';

type ImageEntry = LayerEntry & { layer: number };

function checkPath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0') ||
      (path !== '/' && path.split('/').slice(1).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.artipod'))) {
    throw new Error(`Invalid native image path: ${path}`);
  }
}

/** Convert an image link to an internal path before asking the host to create it. */
function linkDestination(path: string, target?: string): string {
  if (!target || target.includes('\0')) throw new Error(`Invalid native image link: ${path}`);
  const parts = target.startsWith('/') ? [] : posix.dirname(path).split('/').filter(Boolean);
  for (const component of target.split('/')) {
    if (!component || component === '.') continue;
    if (component === '..') {
      if (!parts.length) throw new Error(`Image link escapes its workspace: ${path}`);
      parts.pop();
    } else parts.push(component);
  }
  const destination = '/' + parts.join('/');
  checkPath(destination);
  return destination;
}

function orderLayers(layers: LayerEntry[][]): LayerEntry[][] {
  const lowerParents = new Set<string>();
  return layers.map(layer => {
    const markers: LayerEntry[] = [];
    const content: LayerEntry[] = [];
    const names = new Set<string>();
    for (const entry of layer) {
      checkPath(entry.path);
      if (entry.path === '/' || names.has(entry.path)) throw new Error(`Duplicate or invalid image entry: ${entry.path}`);
      names.add(entry.path);
      const marker = whiteoutTarget(entry.path);
      if (marker?.kind === 'delete') {
        if (marker.target === '/') throw new Error('Invalid image whiteout at the root');
        checkPath(marker.target);
      }
      if (marker) markers.push(entry);
      else {
        // An archive may omit its directory entries. Replace a formerly
        // implied directory's whole subtree in this layer, before any future
        // layer can recreate that directory and expose the old children.
        if (entry.type !== 'dir' && lowerParents.has(entry.path)) {
          markers.push({ ...entry, path: whiteoutPathFor(entry.path) });
        }
        content.push(entry);
      }
    }
    for (const entry of content) {
      for (let parent = posix.dirname(entry.path); parent !== '/' && !lowerParents.has(parent); parent = posix.dirname(parent)) {
        lowerParents.add(parent);
      }
    }
    // Whiteouts apply to lower layers even when the tar lists the marker last.
    return [...markers, ...content];
  });
}

/** A tar hardlink retains its inode when a later layer replaces/removes its target. */
function hardlinkResolver(layers: LayerEntry[][], final: Map<string, ImageEntry>) {
  const views = new Map([[layers.length - 1, final]]);
  return (entry: ImageEntry): ImageEntry => {
    const seen = new Set<string>();
    while (entry.type === 'hardlink') {
      const target = entry.linkTarget ?? '';
      checkPath(target);
      const key = `${entry.layer}:${entry.path}`;
      if (seen.has(key)) throw new Error(`Cyclic image hardlink: ${entry.path}`);
      seen.add(key);
      let view = views.get(entry.layer);
      if (!view) {
        view = mergeLayerEntries(layers.slice(0, entry.layer + 1)).entries;
        views.set(entry.layer, view);
      }
      const source = view.get(target);
      if (!source || (source.type !== 'file' && source.type !== 'hardlink')) {
        throw new Error(`Invalid image hardlink target: ${entry.path} -> ${target}`);
      }
      entry = source;
    }
    return entry;
  };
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
  const { layers: unordered, layerBytes } = await loadImageLayers(store, digest, signal);
  signal?.throwIfAborted();
  if (!Array.isArray(manifest.layers) || manifest.layers.length !== unordered.length) {
    throw new Error('Image layer count does not match its config');
  }
  const layers = orderLayers(unordered);
  const entries = mergeLayerEntries(layers).entries;
  const resolveHardlink = hardlinkResolver(layers, entries);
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
    if (!Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777) throw new Error(`Invalid image mode: ${path}`);
    const name = posix.join(at, path);
    addAncestors(directories, entry.type === 'dir' ? name : posix.dirname(name));
    if (entry.type === 'symlink') {
      const destination = linkDestination(path, entry.linkTarget);
      addAncestors(targetNames, posix.join(at, destination));
      symlinks.set(name, posix.relative(posix.dirname(path), destination) || '.');
    } else if (entry.type === 'file' || entry.type === 'hardlink') {
      const source = resolveHardlink(entry);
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
