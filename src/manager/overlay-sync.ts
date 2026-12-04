/**
 * Overlay write-back (sync plan Phase E, Decision D7): the CoW upper of an
 * opened basis appends layers for files and directories to the ref's head —
 * `echo hi > testfile.txt` really does upload a new layer, `rm` uploads a
 * whiteout. The new head keeps the basis layers verbatim (placeholders
 * stay lazy for every other client) and links the previous head through
 * `org.artipod.parents`; anti-entropy `syncRef` then moves only the new
 * blobs (the server already holds the basis).
 *
 * Convergence note (until Phase F's merge): pushes fast-forward the shared
 * ref; a concurrent remote head is overwritten but stays reachable via the
 * parents DAG — nothing is ever lost, F adds the per-path LWW merge.
 */

import { sha256, type Digest } from '../oci/digest.js';
import {
  buildFileLayer,
  ANNOTATION_ACTOR,
  ANNOTATION_OVERLAY,
  ANNOTATION_PARENTS,
  ANNOTATION_PATH,
} from '../oci/file-layer.js';
import { whiteoutPathFor, type TarWriteEntry } from '../oci/tar.js';
import type { ImageManifest } from '../oci/pull.js';
import type { OciStore } from '../oci/store.js';
import type { ZenFsLike } from '../sandbox/types.js';
import type { PodStore } from './pod-store.js';
import { syncRef, type SyncResult } from './sync.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface OverlayHeadOptions {
  store: OciStore;
  zfs: ZenFsLike;
  ref: string;
  /** Where the overlay's writable upper is mounted (hydrator.overlays). */
  upperAt: string;
  /** Deleted pod paths → deletion timestamp (the whiteout LWW clock). */
  deletions: Map<string, number>;
  actor: string;
  /**
   * Publish semantics: mint layers WITHOUT the overlay annotation, so they
   * become part of the permanent base — a later (even empty) overlay push by
   * the same actor cannot strip them. Use when the upper is retired after
   * the push (blank publish, publish-as).
   */
  permanent?: boolean;
}

export interface OverlayHeadResult {
  changed: boolean;
  manifestDigest: Digest;
  /** Counts file and directory layers plus the whiteout layer when present. */
  overlayLayers: number;
}

type UpperEntry = TarWriteEntry & { mtimeMs: number };

async function walkUpper(zfs: ZenFsLike, upperAt: string): Promise<UpperEntry[]> {
  const p = zfs.promises;
  const out: UpperEntry[] = [];
  const visit = async (dir: string, rel: string): Promise<void> => {
    let names: string[];
    try {
      names = (await p.readdir(dir)) as string[];
    } catch (error) {
      if (dir === upperAt && (error as { code?: string }).code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      const full = `${dir}/${name}`;
      const podPath = `${rel}/${name}`;
      const stats = await p.stat(full);
      const metadata = { path: podPath, mode: Number(stats.mode) & 0o7777, mtimeMs: Number(stats.mtimeMs) };
      if (stats.isDirectory()) {
        out.push({ ...metadata, type: 'dir' });
        await visit(full, podPath);
      } else if (stats.isFile()) {
        const raw = (await p.readFile(full)) as Uint8Array;
        out.push({
          ...metadata, type: 'file',
          content: new Uint8Array(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength),
        });
      }
    }
  };
  await visit(upperAt, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Rebuild the ref's head from (current head minus our previous overlay
 * layers) + a layer per upper entry + a whiteout layer if needed.
 * Deterministic for a given upper state, so a re-push is a no-op.
 */
export async function buildOverlayHead(options: OverlayHeadOptions): Promise<OverlayHeadResult> {
  const { store, zfs, ref, upperAt, deletions, actor, permanent } = options;
  const head = await store.getRef(ref);
  if (!head) throw new Error(`overlay push: no local head for '${ref}' — open it first`);
  const headManifest = JSON.parse(decoder.decode(await store.getBlob(head.manifestDigest))) as ImageManifest;
  const headConfig = JSON.parse(decoder.decode(await store.getBlob(headManifest.config.digest))) as {
    rootfs?: { diff_ids?: string[] };
  };
  const headDiffIds = headConfig.rootfs?.diff_ids ?? [];

  const upperEntries = await walkUpper(zfs, upperAt);
  // A COMPLETELY empty overlay says nothing — never let it strip previous
  // pushes (a fresh session's in-memory upper starts empty; deleting
  // everything on purpose flows through deletions/whiteouts instead).
  if (upperEntries.length === 0 && deletions.size === 0) {
    return { changed: false, manifestDigest: head.manifestDigest, overlayLayers: 0 };
  }

  // Replace only OUR overlay layers the upper actually supersedes (same path,
  // or whited-out). Wholesale replacement assumed the upper still mirrored
  // every previously pushed file — false after the upper is emptied or a
  // fresh session begins, and it silently dropped the missing paths.
  const deleted = [...deletions.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const superseded = new Set<string>(upperEntries.map((entry) => entry.path));
  for (const [path] of deleted) superseded.add(path);
  const emitWhiteout = deleted.length > 0;

  const baseLayers: ImageManifest['layers'] = [];
  const baseDiffIds: string[] = [];
  headManifest.layers.forEach((layer, i) => {
    if (layer.annotations?.[ANNOTATION_OVERLAY] === actor) {
      const path = layer.annotations?.[ANNOTATION_PATH];
      if (path === '.wh' ? emitWhiteout : path && superseded.has(path)) return; // rebuilt below
    }
    baseLayers.push(layer);
    baseDiffIds.push(headDiffIds[i]);
  });

  const layers = [...baseLayers];
  const diffIds = [...baseDiffIds];
  let overlayLayers = 0;

  const putLayer = async (built: Awaited<ReturnType<typeof buildFileLayer>>) => {
    if (!(await store.hasBlob(built.layerDigest))) await store.putBlob(built.compressed, built.layerDigest);
    await store.putUncompressed(built.diffId, built.tar);
    await store.putLayerIndex(built.diffId, built.indexEntries);
    if (!(await store.hasBlob(built.indexDigest))) await store.putBlob(built.indexBytes, built.indexDigest);
    layers.push(built.descriptor);
    diffIds.push(built.diffId);
    overlayLayers += 1;
  };

  for (const entry of upperEntries) {
    await putLayer(
      await buildFileLayer(
        [entry],
        { path: entry.path, mtimeMs: entry.mtimeMs, actor, ...(permanent ? {} : { overlay: actor }) },
      ),
    );
  }

  if (deleted.length > 0) {
    const entries: TarWriteEntry[] = deleted.map(([path, stamp]) => ({
      path: whiteoutPathFor(path),
      type: 'file',
      content: new Uint8Array(0),
      mtimeMs: stamp,
    }));
    const stamp = Math.max(...deleted.map(([, s]) => s));
    await putLayer(await buildFileLayer(entries, { path: '.wh', mtimeMs: stamp, actor, ...(permanent ? {} : { overlay: actor }) }));
  }

  const config = encoder.encode(
    JSON.stringify({ artipod: { formatVersion: 1, publishedFrom: 'overlay' }, rootfs: { type: 'layers', diff_ids: diffIds } }),
  );
  const configDigest = await sha256(config);

  // Same layers + config as the head = nothing to push.
  const same =
    headManifest.layers.length === layers.length &&
    headManifest.layers.every((l, i) => l.digest === layers[i].digest) &&
    headManifest.config.digest === configDigest;
  if (same) return { changed: false, manifestDigest: head.manifestDigest, overlayLayers };

  if (!(await store.hasBlob(configDigest))) await store.putBlob(config, configDigest);
  const manifest: ImageManifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest, size: config.length },
    layers,
    annotations: {
      [ANNOTATION_ACTOR]: actor,
      [ANNOTATION_PARENTS]: JSON.stringify([head.manifestDigest]),
    },
  };
  const manifestBytes = encoder.encode(JSON.stringify(manifest));
  const manifestDigest = await sha256(manifestBytes);
  if (!(await store.hasBlob(manifestDigest))) await store.putBlob(manifestBytes, manifestDigest);
  await store.putRef(ref, manifestDigest, manifest.mediaType!);
  return { changed: true, manifestDigest, overlayLayers };
}

export interface OverlayPushResult {
  pushed: boolean;
  manifestDigest: Digest;
  overlayLayers: number;
  sync?: SyncResult;
}

/** Build the overlay head locally, then anti-entropy it to the manager. */
export async function pushOverlay(
  options: OverlayHeadOptions & { remote: PodStore },
): Promise<OverlayPushResult> {
  const head = await buildOverlayHead(options);
  if (!head.changed) {
    // Nothing new locally. Retry the transfer only when the remote is
    // missing or strictly behind us — pushing an unchanged head at a
    // remote that MOVED would regress it (merge-on-push protects wired
    // remotes, but plain stores take putRef literally).
    const remoteRef = await options.remote.getRef(options.ref);
    if (remoteRef?.manifestDigest === head.manifestDigest) {
      return { pushed: false, manifestDigest: head.manifestDigest, overlayLayers: head.overlayLayers };
    }
    if (remoteRef) {
      const { isAncestor } = await import('./merge.js');
      const behind = await isAncestor(options.store, remoteRef.manifestDigest, head.manifestDigest);
      if (!behind) {
        return { pushed: false, manifestDigest: head.manifestDigest, overlayLayers: head.overlayLayers };
      }
    }
  }
  const sync = await syncRef(options.store, options.remote, options.ref);
  return { pushed: true, manifestDigest: head.manifestDigest, overlayLayers: head.overlayLayers, sync };
}
