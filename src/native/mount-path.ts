import { constants } from 'node:fs';
import { open, readFile, readlink } from 'node:fs/promises';
import { posix } from 'node:path';

interface FilesystemPath {
  device: string;
  path: string;
}

function mountPath(field: string): string {
  // mountinfo escapes spaces, tabs, newlines and literal backslashes in both
  // pathname fields. Decode once so an escaped backslash stays literal.
  return field.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Translate a namespace path to its location on the underlying filesystem. */
export function linuxFilesystemPath(path: string, mounts: string, mountId?: string): FilesystemPath {
  if (!path.startsWith('/') || path.includes('\0') || path !== posix.normalize(path) || (path.length > 1 && path.endsWith('/'))) {
    throw new Error('Expected a canonical absolute Linux pathname');
  }
  let chosen: { mount: string; rootField: string; device: string } | undefined;
  const ancestors = new Set<string>();
  for (const line of mounts.trimEnd().split('\n')) {
    const [id, , device, rootField, mountField] = line.split(' ');
    if (mountId !== undefined && id !== mountId) continue;
    if (!/^\d+$/.test(id) || !mountField?.startsWith('/')) throw new Error('Cannot verify Linux mountinfo mount point');
    const mount = mountPath(mountField);
    if (mount !== '/' && path !== mount && !path.startsWith(mount + '/')) continue;
    if (ancestors.has(mount) || (mountId !== undefined && chosen)) {
      throw new Error('Ambiguous Linux mount for pathname');
    }
    ancestors.add(mount);
    if (!chosen || mount.length > chosen.mount.length) {
      chosen = { mount, rootField, device };
    }
  }
  if (!chosen) throw new Error('Cannot match pathname to its Linux mount');
  // Namespace handles (nsfs) have roots such as net:[4026531840]. They
  // can coexist with ordinary mounts, but have no filesystem pathname.
  if (!chosen.rootField?.startsWith('/') || !/^\d+:\d+$/.test(chosen.device)) {
    throw new Error('Cannot verify filesystem location of selected Linux mount');
  }
  return { device: chosen.device, path: posix.join(mountPath(chosen.rootField), posix.relative(chosen.mount, path)) };
}

/** Use the kernel's mount ID when overmounts hide longer textual path matches. */
export async function readLinuxFilesystemPath(path: string, mounts: string): Promise<FilesystemPath> {
  const O_PATH = 0x200000;
  const handle = await open(path, O_PATH | constants.O_NOFOLLOW);
  try {
    const fd = `/proc/self/fd/${handle.fd}`;
    if ((await handle.stat()).isSymbolicLink() || await readlink(fd) !== path) {
      throw new Error('Linux pathname changed while resolving its mount');
    }
    const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
    const id = info.match(/^mnt_id:\s*(\d+)$/m)?.[1];
    if (!id) throw new Error('Cannot read Linux mount ID');
    return linuxFilesystemPath(path, mounts, id);
  } finally {
    await handle.close();
  }
}
