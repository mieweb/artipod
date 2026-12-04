/** Host-side orchestration for `artipod run --runtime srt`. */
import { chmod, lstat, mkdir, mkdtemp, opendir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { assertSafeCheckpointMetadata, withWorkspaceLock } from '../checkpoint-workspace.js';
import { OciLayoutPodStore } from '../manager/pod-store.js';
import { storeTransport } from '../manager/sync.js';
import { nodePodFs } from '../nodePodFs.js';
import { createNativeWorkspaceFs } from '../oci/node-workspace.js';
import { pullImage } from '../oci/pull.js';
import { newSuperblock, OciStore, parseSuperblock, SUPERBLOCK_PATH } from '../oci/store.js';
import { DirectRegistryTransport, formatImageRef, parseImageRef } from '../oci/transport.js';
import { materializeNativeImage } from './image.js';
import { requireSrt, runSrtShell } from './runner.js';
import { assertProtectedDirectory, createProtectedVolume, removeSessionTree } from './volume.js';
import { assertSrtWritablePath } from './writable-path.js';

interface NativeRunArgs {
  ref?: string;
  command?: string;
  dir?: string;
  store: string;
  podsRoot: string;
  rm: boolean;
  at?: string;
  forceRegistry: boolean;
  bases: string[];
  volumes: string[];
}

/** Check the nearest existing ancestor before creating even a named directory. */
async function protectedParent(path: string): Promise<string> {
  let existing: string | undefined;
  try {
    existing = await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path === dirname(path)) throw error;
  }
  if (existing) {
    await assertSrtWritablePath(existing, { forNewChild: true });
    await assertProtectedDirectory(existing);
    return existing;
  }
  const parent = await protectedParent(dirname(path));
  const directory = join(parent, basename(path));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  await assertProtectedDirectory(canonical);
  return canonical;
}

/** Existing host directories can contain sockets or hardlinks to an outside file. */
async function checkExistingWorkspace(root: string): Promise<void> {
  await assertSrtWritablePath(root);
  const home = await realpath(homedir());
  if (root === parse(root).root || root === home || home.startsWith(root + '/')) {
    throw new Error('SRT requires a dedicated workspace directory');
  }
  await assertProtectedDirectory(root, { includeNestedMounts: true });
  await assertSafeCheckpointMetadata(root);
  const links = new Map<string, { total: number; inside: number }>();
  async function visit(dir: string): Promise<void> {
    for await (const entry of await opendir(dir)) {
      const path = join(dir, entry.name);
      const stat = await lstat(path, { bigint: true });
      if (stat.isDirectory()) await visit(path);
      else if (stat.isFile() && stat.nlink > 1n) {
        const key = `${stat.dev}:${stat.ino}`;
        const group = links.get(key) ?? { total: Number(stat.nlink), inside: 0 };
        group.inside++;
        links.set(key, group);
      } else if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('SRT workspace contains a special file');
    }
  }
  await visit(root);
  if ([...links.values()].some(group => group.inside !== group.total)) {
    throw new Error('SRT workspace contains a file hardlinked outside the workspace');
  }
}

async function loadRef(args: NativeRunArgs, root: string, cache: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const name = args.ref!;
  const ref = parseImageRef(name);
  // All fetched/decompressed layers live on the protected backing. The shared
  // OCI store is a read-only source and is never populated during native runs.
  const source = new OciLayoutPodStore(nodePodFs(), resolve(args.store));
  const local = !args.forceRegistry && (await source.getRef(name) ?? await source.getRef(formatImageRef(ref)));
  const transport = local ? storeTransport(source) : new DirectRegistryTransport();
  // The exact name won the lookup above. Pin it before short-name expansion
  // can resolve a different local tag. Platform selection may request its own digest.
  const selected = local ? { ...ref, digest: ref.digest ?? local.manifestDigest } : ref;
  const cacheStore = new OciStore(createNativeWorkspaceFs(cache), { storagePolicy: 'plaintext' });
  await cacheStore.init();
  const image = await pullImage({ store: cacheStore, transport, ref: selected, signal });
  await materializeNativeImage(cacheStore, image.manifestDigest, root, args.at ?? '/', signal);
}

async function discardUnusedPod(work: string, identity: { dev: number; ino: number }, started: boolean, fromImage: boolean): Promise<void> {
  const current = await lstat(work);
  if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error('SRT workspace moved during execution');
  if (!started || (!fromImage && (await readdir(work)).every(name => name === '.artipod'))) {
    await removeSessionTree(work);
  }
}

/** Publish a complete marker on the same volume, coordinated with native checkpoints. */
async function touchResumedPod(root: string): Promise<void> {
  await withWorkspaceLock(root, async () => {
    const path = join(root, SUPERBLOCK_PATH);
    const marker = parseSuperblock(await readFile(path, 'utf8'));
    if (marker.podId !== basename(root)) throw new Error('SRT: invalid kept pod identity');
    const temporary = await mkdtemp(join(dirname(path), 'resume-'));
    try {
      const replacement = join(temporary, 'superblock.json');
      const mode = (await lstat(path)).mode & 0o777;
      await writeFile(replacement, JSON.stringify({ ...marker, updatedAt: new Date().toISOString() }, null, 2), { mode });
      await chmod(replacement, mode);
      await rename(replacement, path);
    } finally {
      await removeSessionTree(temporary);
    }
  });
}

export async function runNativePod(args: NativeRunArgs, resumed: string | null): Promise<number> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('SRT requires macOS or Linux');
  if (args.bases.length || args.volumes.length) throw new Error('SRT runs a single workspace. Use artipod import and run the resulting ref, or use --dir for an existing protected workspace.');
  if (args.rm && args.dir) throw new Error('SRT: choose --rm for a temporary workspace or --dir for an existing workspace');
  if (args.dir && args.ref) throw new Error('SRT: --dir opens an existing workspace. Run the image ref without --dir to create a new pod.');
  if ((args.at || args.forceRegistry) && (!args.ref || resumed)) throw new Error('SRT: --at and --registry require an image ref');
  requireSrt();

  const controller = new AbortController();
  const abort = () => controller.abort();
  let foregroundShell = false;
  const interrupt = () => { if (!foregroundShell) abort(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', abort);
  process.on('SIGHUP', abort);
  try {
    const existing = args.dir ?? resumed;
    const root = existing ? await realpath(existing) : undefined;
    if (root) await checkExistingWorkspace(root);
    if (root && resumed) await touchResumedPod(root);
    const parent = args.rm || root ? undefined : await protectedParent(resolve(args.podsRoot));
    const volume = parent ? undefined : await createProtectedVolume();
    const stage = parent ? await mkdtemp(join(parent, '.artipod-srt-')) : volume!.root;
    try {
      const scratch = join(stage, 'tmp');
      await mkdir(scratch, { mode: 0o700 });
      let work = root ?? join(stage, 'workspace');
      let createdPod: { id: string; dev: number; ino: number } | undefined;
      if (!root) {
        await mkdir(work, { mode: 0o700 });
        if (args.ref) {
          const cache = join(stage, 'cache');
          await mkdir(cache, { mode: 0o700 });
          await loadRef(args, work, cache, controller.signal);
        }
        controller.signal.throwIfAborted();
        if (parent) {
          const sb = newSuperblock();
          await mkdir(join(work, '.artipod'), { recursive: true, mode: 0o700 });
          await writeFile(join(work, SUPERBLOCK_PATH), JSON.stringify(sb, null, 2), { flag: 'wx', mode: 0o600 });
          const destination = join(parent, sb.podId);
          const { dev, ino } = await lstat(work);
          await rename(work, destination);
          work = destination;
          createdPod = { id: sb.podId, dev, ino };
        }
      }
      let started = false;
      try {
        controller.signal.throwIfAborted();
        // An interactive Ctrl-C interrupts the foreground command in the worker.
        foregroundShell = true;
        return await runSrtShell(work, args.command, {
          scratchDirectory: scratch, signal: controller.signal,
          onStarted: () => {
            started = true;
            if (createdPod) process.stderr.write(`SRT pod ${createdPod.id} at ${work}\n`);
          },
        });
      } finally {
        if (createdPod) await discardUnusedPod(work, createdPod, started, !!args.ref);
      }
    } finally {
      foregroundShell = false;
      if (volume) await volume.close();
      else await removeSessionTree(stage);
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', abort);
    process.off('SIGHUP', abort);
  }
}
