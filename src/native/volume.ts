import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { assertSrtWritablePath } from './writable-path.js';

const exec = promisify(execFile);
const hdiutil = '/usr/bin/hdiutil';

export interface ProtectedVolume {
  /** Private directory on the verified filesystem. Children may contain pod data. */
  root: string;
  close(): Promise<void>;
}

async function command(file: string, args: string[], input?: Buffer | string): Promise<string> {
  const result = exec(file, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  // An early child exit reports its diagnostic through execFile.
  result.child.stdin?.on('error', () => {});
  result.child.stdin?.end(input);
  return (await result).stdout;
}

async function plist(xml: string): Promise<Record<string, unknown>> {
  return JSON.parse(await command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], xml));
}

interface AttachedImage {
  'image-path': string;
  'image-encrypted': boolean;
  'system-entities': { 'dev-entry': string; 'mount-point'?: string }[];
}

async function attachedImages(): Promise<AttachedImage[]> {
  const data = await plist(await command(hdiutil, ['info', '-plist']));
  if (!Array.isArray(data.images)) throw new Error('Cannot verify attached SRT disk images');
  return data.images;
}

async function isEncryptedApfs(path: string): Promise<boolean> {
  const df = await command('/bin/df', ['-P', path]);
  const device = df.match(/^\/dev\/disk\d+(?:s\d+)*\s/m)?.[0].trim();
  if (!device) return false;
  const info = await plist(await command('/usr/sbin/diskutil', ['info', '-plist', device]));
  if (info.DeviceNode !== device || info.FilesystemType !== 'apfs' || typeof info.MountPoint !== 'string' ||
      (await fs.stat(info.MountPoint)).dev !== (await fs.stat(path)).dev) return false;
  if (info.FileVault === true || info.EncryptionThisVolumeProper === true) return true;
  // Encryption may be at the disk-image layer. A shadow file would redirect
  // writes away from the encrypted image, so it cannot satisfy this check.
  return (await attachedImages()).some(image => image['image-encrypted'] === true &&
    !Object.keys(image).some(key => key.includes('shadow')) &&
    image['system-entities'].some(entity => entity['dev-entry'] === device && entity['mount-point'] === info.MountPoint));
}

async function isProtectedLinuxMount(path: string): Promise<boolean> {
  const directory = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    // Match the kernel's mount ID, including bind mounts, instead of matching a pathname prefix.
    const fdinfo = await fs.readFile(`/proc/self/fdinfo/${directory.fd}`, 'utf8');
    const id = fdinfo.match(/^mnt_id:\s*(\d+)$/m)?.[1];
    const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
    const line = mounts.split('\n').find(entry => entry.startsWith(`${id} `));
    if (!line) return false;
    const [mount, superblock] = line.split(' - ');
    const [type, , options] = superblock.split(' ');
    if (type === 'ramfs') return true;
    // The mount itself must prevent swapping, including after a crashed session.
    if (type === 'tmpfs') return options.split(',').includes('noswap');
    if (type !== 'ext4') return false;

    // Only a filesystem directly on a dm-crypt device is supported. A crypt
    // ancestor beneath a layered/multi-device mapping is insufficient proof.
    const [major, minor] = mount.split(' ')[2].split(':');
    // dmsetup table masks keys by default. Check each segment's algorithm:
    // the kernel crypt target also supports the identity cipher (cipher_null).
    const mapping = await command('/usr/sbin/dmsetup', ['table', '--major', major, '--minor', minor]);
    const aesMapping = /^\d+\s+\d+\s+crypt\s+(?:aes-xts-plain64|capi:xts\(aes\)-plain64|aes-cbc-essiv:sha256)\s/;
    if (!mapping.trim().split('\n').every(row => aesMapping.test(row))) return false;
    // An external journal can persist filenames and file data on a second device.
    const header = await command('/usr/sbin/tune2fs', ['-l', `/dev/block/${major}:${minor}`]);
    const features = header.match(/^Filesystem features:\s*(.+)$/m)?.[1].split(/\s+/);
    return !!features && (!features.includes('has_journal') || /^Journal inode:\s*[1-9]\d*\s*$/m.test(header));
  } finally {
    await directory.close();
  }
}

async function rejectLinuxMounts(root: string, includeRoot: boolean): Promise<void> {
  const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8');
  for (const line of mountinfo.trimEnd().split('\n')) {
    const target = line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (target === root ? includeRoot : target.startsWith(root.endsWith('/') ? root : root + '/')) {
      throw new Error(`Mount boundary in SRT workspace: ${target}`);
    }
  }
}

async function rejectNestedMounts(root: string): Promise<void> {
  if (process.platform === 'linux') return rejectLinuxMounts(root, false);
  // APFS firmlink aliases can make textual mount paths differ. Check device
  // identity on the actual directory entries and never follow a symlink.
  const { dev } = await fs.stat(root);
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      const info = await fs.lstat(child);
      if (info.dev !== dev) throw new Error(`Nested mount in SRT workspace: ${child}`);
      if (info.isDirectory()) dirs.push(child);
    }
  }
}

/**
 * Remove a private, quiescent session tree after its workers have exited.
 * An image or program can create mode-000 directories. Restore access only
 * on these directories, never on regular files (which may be hardlinked).
 */
export async function removeSessionTree(root: string): Promise<void> {
  let original;
  try { original = await fs.lstat(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (dirname(root) === root || !original.isDirectory() || await fs.realpath(root) !== root ||
      original.dev !== (await fs.stat(dirname(root))).dev) throw new Error(`Refusing to remove non-session directory ${root}`);
  if (process.platform === 'linux') await rejectLinuxMounts(root, true);
  const dirs = [root];
  while (dirs.length) {
    const path = dirs.pop()!;
    const info = await fs.lstat(path);
    if (info.dev !== original.dev || !info.isDirectory() || await fs.realpath(path) !== path) {
      throw new Error(`SRT cleanup encountered a changed directory or mount at ${path}`);
    }
    if ((info.mode & 0o700) !== 0o700) {
      if (process.platform === 'linux') {
        // O_PATH obtains the inode even when it has mode 000. chmod through its
        // procfs fd so a path replacement cannot redirect the permission change.
        const O_PATH = 0x200000;
        const handle = await fs.open(path, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY);
        try {
          const pinned = await handle.stat();
          if (pinned.ino !== info.ino || pinned.dev !== info.dev) throw new Error('SRT cleanup directory was replaced');
          await fs.chmod(`/proc/self/fd/${handle.fd}`, (pinned.mode & 0o777) | 0o700);
        } finally { await handle.close(); }
      } else if (process.platform === 'darwin') {
        // Node's Darwin lchmod opens the target for writing and rejects directories.
        await command('/bin/chmod', ['-h', 'u+rwx', path]);
      } else throw new Error('SRT cleanup requires macOS or Linux');
    }
    for (const name of await fs.readdir(path)) {
      const child = join(path, name);
      const entry = await fs.lstat(child);
      if (entry.dev !== original.dev) throw new Error(`Mount boundary in SRT cleanup: ${child}`);
      if (entry.isDirectory()) dirs.push(child);
    }
  }
  const current = await fs.lstat(root);
  if (current.dev !== original.dev || current.ino !== original.ino) throw new Error('SRT session was replaced before cleanup');
  await fs.rm(root, { recursive: true, force: true });
}

/** Validate a canonical directory. Check descendants before using an existing workspace. */
export async function assertProtectedDirectory(path: string, options: { includeNestedMounts?: boolean } = {}): Promise<void> {
  if ((await fs.realpath(path)) !== path || !(await fs.stat(path)).isDirectory()) {
    throw new Error('SRT storage requires an existing canonical directory');
  }
  let protectedMount = false;
  try {
    if (process.platform === 'darwin') protectedMount = await isEncryptedApfs(path);
    if (process.platform === 'linux') protectedMount = await isProtectedLinuxMount(path);
  } catch (cause) {
    throw new Error(`Cannot verify protected SRT storage at ${path}`, { cause });
  }
  if (!protectedMount) {
    throw new Error(`SRT requires verified protected storage at ${path} (encrypted APFS, ext4 directly on AES dm-crypt, ramfs, or tmpfs mounted with noswap)`);
  }
  if (options.includeNestedMounts) await rejectNestedMounts(path);
}

async function createMacVolume(): Promise<ProtectedVolume> {
  const base = await fs.realpath(tmpdir());
  await assertSrtWritablePath(base, { forNewChild: true });
  const parent = await fs.mkdtemp(join(base, 'artipod-srt-'));
  const image = join(parent, 'volume.sparseimage');
  const mount = join(parent, 'mount');
  const parentDevice = (await fs.stat(parent)).dev;
  const isMounted = async () => {
    try { return (await fs.stat(mount)).dev !== parentDevice; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  };
  async function attachedDevice(): Promise<string | undefined> {
    const attached = (await attachedImages()).find(entry => entry['image-path'] === image);
    if (!attached) return undefined;
    const device = attached['system-entities'].find(entity => /^\/dev\/disk\d+$/.test(entity['dev-entry']))?.['dev-entry'];
    if (typeof device !== 'string') throw new Error(`Cannot identify attached SRT image at ${image}`);
    return device;
  }
  const detachAndRemove = async () => {
    // This image is private to the session and is discarded after writeback.
    // An interrupted attach may leave a device even without a mounted volume.
    // Never traverse the mount point or unlink the backing of an attached disk.
    const device = await attachedDevice();
    if (device) await command(hdiutil, ['detach', '-force', device]);
    if (await isMounted() || (device && await attachedDevice())) throw new Error(`SRT image remains attached at ${image}`);
    await fs.rm(image, { force: true });
    for (const path of [mount, parent]) {
      try { await fs.rmdir(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  };
  let closing: Promise<void> | undefined;
  const close = () => closing ??= detachAndRemove().catch(error => {
    closing = undefined;
    throw error;
  });
  const pass = Buffer.from(randomBytes(32).toString('hex') + '\n');
  try {
    // Leave a non-writable empty directory beneath the mount.
    await fs.mkdir(mount, { mode: 0o500 });
    await command(hdiutil, ['create', '-size', '8g', '-type', 'SPARSE', '-fs', 'Case-sensitive APFS',
      '-volname', 'Artipod', '-nospotlight', '-encryption', 'AES-256', '-stdinpass', image], pass);
    const info = await plist(await command(hdiutil, ['isencrypted', '-plist', image]));
    if (info.encrypted !== true) throw new Error('SRT disk image encryption verification failed');
    await command(hdiutil, ['attach', '-stdinpass', '-noautoopen', '-mount', 'required', '-mountpoint', mount, image], pass);
    if (!await isMounted()) throw new Error('SRT encrypted image did not mount');
    const root = join(mount, 'session');
    await fs.mkdir(root, { mode: 0o700 });
    return { root, close };
  } catch (cause) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([cause, cleanup], `SRT volume setup and cleanup failed at ${parent}`, { cause: cleanup }); }
    throw cause;
  } finally {
    pass.fill(0);
  }
}

export async function createProtectedVolume(): Promise<ProtectedVolume> {
  if (process.platform === 'darwin') return createMacVolume();
  if (process.platform !== 'linux') throw new Error('SRT protected volumes require macOS or Linux');
  const parent = await fs.realpath(process.env.ARTIPOD_SRT_TMPDIR || '/dev/shm');
  await assertSrtWritablePath(parent, { forNewChild: true });
  await assertProtectedDirectory(parent);
  const root = await fs.mkdtemp(join(parent, 'artipod-srt-'));
  const close = () => removeSessionTree(root);
  try {
    await assertProtectedDirectory(root);
    return { root, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
