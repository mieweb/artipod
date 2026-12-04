/** Copy a single, already-confined Artipod project into a private native workdir. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import * as native from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ZenFsLike } from '../sandbox/types.js';
import { whiteoutTarget } from '../oci/tar.js';

export interface NativeProjectTreeOptions {
  maxEntries?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}
type ProjectFs = ZenFsLike['promises'];
type DirectoryEntry = { kind: 'directory'; mode: number };
type OriginalEntry = DirectoryEntry | { kind: 'file'; digest: string; mode: number };
type OutputEntry = DirectoryEntry | { kind: 'file'; mode: number; bytes?: Buffer };

const DEFAULT_MAX_ENTRIES = 4_096;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 64;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function treeBudget({ maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES, signal }: NativeProjectTreeOptions) {
  if (![maxEntries, maxBytes].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
    throw new Error('Invalid native project tree limits');
  }
  let remainingEntries = maxEntries;
  let remainingBytes = maxBytes;
  return {
    countEntry() {
      signal?.throwIfAborted();
      if (--remainingEntries < 0) throw new Error('Native project tree entry limit exceeded');
    },
    countBytes(size: number) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(size) || size < 0 || size > remainingBytes) {
        throw new Error('Native project tree byte limit exceeded');
      }
      remainingBytes -= size;
    },
  };
}

function childPath(parent: string, name: string): string {
  // A native pathname component must round-trip through Artipod's POSIX/OCI
  // representation. OCI whiteouts and Artipod's own metadata are not user files.
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    Buffer.byteLength(name) > 255 ||
    name.includes('/') ||
    name.includes('\\') ||
    [...name].some((character) => character < ' ' || character === '\u007f') ||
    whiteoutTarget('/' + name.toLowerCase()) !== null ||
    name.toLowerCase() === '.artipod' ||
    Buffer.from(name, 'utf8').toString('utf8') !== name
  ) {
    throw new Error('Unsupported or reserved native project path');
  }
  return parent ? `${parent}/${name}` : name;
}

function fileDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertRegularFile(stat: { isFile(): boolean; nlink: number }, path: string, virtual = false) {
  // Artipod's immutable OCI lower reports zero links for a regular file.
  // Native scratch must always report exactly one, including newly opened fds.
  if (!stat.isFile() || (stat.nlink !== 1 && !(virtual && stat.nlink === 0))) {
    throw new Error(
      `Unsupported project entry (expected a regular file with a single link): ${path}`,
    );
  }
}

// A virtual read can wait for remote hydration and does not accept a signal.
// Race just that read. The caller still waits for every native write it starts.
async function stagingRead<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const value = await Promise.race([read(), interrupted]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function stageProject(fs: ProjectFs, directory: string, limits: NativeProjectTreeOptions) {
  const original = new Map<string, OriginalEntry>();
  const budget = treeBudget(limits);
  async function stage(parent: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) throw new Error('Native project tree depth limit exceeded');
    for (const name of await stagingRead(limits.signal, () => fs.readdir('/' + parent))) {
      budget.countEntry();
      const path = childPath(parent, name);
      const virtualPath = '/' + path;
      const stagedPath = join(directory, path);
      const stat = await stagingRead(limits.signal, () => fs.lstat(virtualPath));
      const mode = stat.mode & 0o777;
      if (stat.isDirectory()) {
        await native.mkdir(stagedPath, { mode: 0o700 });
        original.set(path, { kind: 'directory', mode });
        await stage(path, depth + 1);
        await native.chmod(stagedPath, mode);
      } else {
        assertRegularFile(stat, path, true);
        budget.countBytes(stat.size);
        const bytes = await stagingRead(limits.signal, () => fs.readFile(virtualPath));
        if (bytes.byteLength !== stat.size)
          throw new Error('Project file size changed during staging');
        await native.writeFile(stagedPath, bytes, { flag: 'wx', mode: 0o600 });
        await native.chmod(stagedPath, mode);
        original.set(path, { kind: 'file', digest: fileDigest(bytes), mode });
      }
    }
  }
  await stage('', 0);
  return original;
}

// Pin the quiescent checkout inode under our own name before changing its
// mode. A symlink, replacement, or inode with a link outside the checkout
// must never gain read permission as a side effect of inspection.
async function openForInspection(path: string, expected: Stats): Promise<native.FileHandle> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (expected.mode & 0o400) return native.open(path, flags);
  const alias = join(dirname(path), '.artipod-read-' + randomUUID());
  let file: native.FileHandle | undefined;
  await native.link(path, alias);
  try {
    try {
      const pinned = await native.lstat(alias);
      if (!pinned.isFile() || pinned.dev !== expected.dev || pinned.ino !== expected.ino || pinned.nlink !== 2) {
        throw new Error('Native project file changed before inspection');
      }
      const mode = pinned.mode & 0o7777;
      await native.chmod(alias, mode | 0o400);
      try { file = await native.open(alias, flags); }
      finally { await native.chmod(alias, mode); }
    } finally {
      await native.unlink(alias);
    }
    return file;
  } catch (error) {
    await file?.close();
    throw error;
  }
}

/** Read through the verified descriptor, bounded even if its size changes. */
async function readOutput(path: string, expected: Stats, budget: ReturnType<typeof treeBudget>, signal?: AbortSignal) {
  const file = await openForInspection(path, expected);
  try {
    const stat = await file.stat();
    assertRegularFile(stat, path);
    if (stat.dev !== expected.dev || stat.ino !== expected.ino) throw new Error('Native project file changed before inspection');
    budget.countBytes(stat.size);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error('Native project file shrank while being read');
      offset += bytesRead;
    }
    if ((await file.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) {
      throw new Error('Native project file grew while being read');
    }
    return { bytes, mode: expected.mode & 0o777 };
  } finally {
    await file.close();
  }
}

async function inspectOutput(directory: string, original: Map<string, OriginalEntry>, limits: NativeProjectTreeOptions) {
  const output = new Map<string, OutputEntry>();
  const budget = treeBudget(limits);
  async function inspect(parent: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) throw new Error('Native project tree depth limit exceeded');
    // Stream directory entries too. A command can create many empty files.
    // Latin-1 round-trips every native byte before strict UTF-8 decoding,
    // including filenames a default string Dirent would silently replace.
    const dir = await native.opendir(join(directory, parent), { encoding: 'latin1' });
    for await (const entry of dir) {
      budget.countEntry();
      const path = childPath(parent, utf8.decode(Buffer.from(entry.name, 'latin1')));
      const stagedPath = join(directory, path);
      const stat = await native.lstat(stagedPath);
      if (stat.isDirectory()) {
        const mode = stat.mode & 0o777;
        output.set(path, { kind: 'directory', mode });
        // Native writers have stopped. Traverse even a mode-000 directory in
        // this private checkout, retaining its actual mode for the virtual tree.
        if ((mode & 0o700) !== 0o700) await native.chmod(stagedPath, mode | 0o700);
        await inspect(path, depth + 1);
      } else {
        assertRegularFile(stat, path);
        const { bytes, mode } = await readOutput(stagedPath, stat, budget, limits.signal);
        const previous = original.get(path);
        const changed = previous?.kind !== 'file' || previous.digest !== fileDigest(bytes);
        output.set(path, { kind: 'file', mode, bytes: changed ? bytes : undefined });
      }
    }
  }
  await inspect('', 0);
  return output;
}

async function reconcile(fs: ProjectFs, original: Map<string, OriginalEntry>, output: Map<string, OutputEntry>, signal?: AbortSignal): Promise<void> {
  // A command can make a directory writable, edit its children, then restore
  // its original mode. Open only ancestors needed by actual changes.
  const unlocked = new Set<string>();
  async function prepareParents(path: string): Promise<void> {
    const separator = path.lastIndexOf('/');
    if (separator < 0) return;
    const parent = path.slice(0, separator);
    await prepareParents(parent);
    const entry = original.get(parent);
    if (entry?.kind === 'directory' && (entry.mode & 0o700) !== 0o700 && !unlocked.has(parent)) {
      signal?.throwIfAborted();
      await fs.chmod('/' + parent, entry.mode | 0o700);
      unlocked.add(parent);
    }
  }

  // The original traversal inserted parents first. Remove children first,
  // including the old children of any directory that became a regular file.
  // Never recursively delete a path that wasn't in the original snapshot.
  for (const [path, previous] of Array.from(original).reverse()) {
    signal?.throwIfAborted();
    if (output.get(path)?.kind === previous.kind) continue;
    await prepareParents(path);
    if (previous.kind === 'directory') await fs.rmdir('/' + path);
    else await fs.unlink('/' + path);
  }
  for (const [path, next] of output) {
    signal?.throwIfAborted();
    const virtualPath = '/' + path;
    const previous = original.get(path);
    if (next.kind === 'directory') {
      if (previous?.kind !== 'directory') {
        await prepareParents(path);
        await fs.mkdir(virtualPath, { mode: 0o700 });
      }
    } else {
      if (next.bytes === undefined && previous?.kind === 'file' && previous.mode === next.mode) continue;
      await prepareParents(path);
      if (next.bytes !== undefined) await fs.writeFile(virtualPath, next.bytes);
      if (previous?.kind !== 'file' || previous.mode !== next.mode) await fs.chmod(virtualPath, next.mode);
    }
  }
  // Finalize directory modes only after their children, deepest first.
  for (const [path, next] of Array.from(output).reverse()) {
    if (next.kind !== 'directory') continue;
    const previous = original.get(path);
    if (previous?.kind === 'directory' && previous.mode === next.mode && !unlocked.has(path)) continue;
    signal?.throwIfAborted();
    await prepareParents(path);
    await fs.chmod('/' + path, next.mode);
  }
}

/**
 * Caller holds exclusive access to sandbox.zfs for the turn, owns scratch
 * cleanup, and resolves execute only after all native writers have stopped.
 * A returned nonzero exit still reconciles writes. Execution errors and invalid
 * output leave the virtual tree untouched. Cancellation or I/O failure while
 * applying a validated delta can leave partial changes in the overlay. Discard
 * that overlay without pushing and reopen the project before its next use.
 */
export async function withNativeProjectTree<T>(
  zfs: ZenFsLike,
  directory: string,
  execute: (directory: string) => Promise<T>,
  limits: NativeProjectTreeOptions = {},
): Promise<T> {
  limits.signal?.throwIfAborted();
  const root = await native.lstat(directory);
  if (!root.isDirectory() || (root.mode & 0o077) !== 0) {
    throw new Error('Native project workdir must be a private directory');
  }
  const dir = await native.opendir(directory);
  try {
    if (await dir.read()) throw new Error('Native project workdir must be empty');
  } finally {
    await dir.close();
  }
  const original = await stageProject(zfs.promises, directory, limits);
  limits.signal?.throwIfAborted();
  const result = await execute(directory);
  limits.signal?.throwIfAborted();
  const after = await native.lstat(directory);
  if (
    !after.isDirectory() ||
    after.dev !== root.dev ||
    after.ino !== root.ino ||
    (after.mode & 0o077) !== 0
  ) {
    throw new Error('Native project workdir was replaced or made public');
  }
  // The command may have locked the checkout root too. It is private host
  // staging, so its mode is never imported into the project's virtual root.
  if ((after.mode & 0o700) !== 0o700) await native.chmod(directory, 0o700);
  const output = await inspectOutput(directory, original, limits);
  limits.signal?.throwIfAborted();
  await reconcile(zfs.promises, original, output, limits.signal);
  limits.signal?.throwIfAborted();
  return result;
}
