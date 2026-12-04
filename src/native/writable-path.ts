import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readLinuxFilesystemPath } from './mount-path.js';
import { trustedSrtInstallations } from './trusted-installations.js';

interface Directory {
  own: string[];
  ancestry: Set<string>;
}

function ancestors(path: string): string[] {
  const result = [path];
  while (dirname(path) !== path) {
    path = dirname(path);
    result.push(path);
  }
  return result;
}

/** A Linux bind alias can enter partway down a tree. APFS can give the same directory several path spellings. */
async function describeDirectories(paths: string[]): Promise<Directory[]> {
  const mounts = process.platform === 'linux' ? await readFile('/proc/self/mountinfo', 'utf8') : undefined;
  const inodes = new Map<string, Promise<string>>();
  const inode = (directory: string): Promise<string> => {
    let result = inodes.get(directory);
    if (!result) {
      result = stat(directory, { bigint: true }).then(info => `${info.dev}:${info.ino}`);
      inodes.set(directory, result);
    }
    return result;
  };
  return Promise.all(paths.map(async input => {
    const path = await realpath(input);
    const entries = ancestors(path);
    const ids = await Promise.all(entries.map(inode));
    const directory = { own: [ids[0]], ancestry: new Set(ids) };
    if (mounts !== undefined) {
      const physical = await readLinuxFilesystemPath(path, mounts);
      directory.own.push(`${physical.device}:${physical.path}`);
      for (const name of ancestors(physical.path)) directory.ancestry.add(`${physical.device}:${name}`);
    }
    return directory;
  }));
}

function contains(parent: Directory, child: Directory): boolean {
  return parent.own.some(key => child.ancestry.has(key));
}

async function inspectWritablePaths(paths: string[]) {
  const { roots, aliasOwners } = await trustedSrtInstallations();
  const locations = await describeDirectories([...paths, ...roots, ...aliasOwners]);
  return {
    writable: locations.slice(0, paths.length),
    installations: locations.slice(paths.length, paths.length + roots.length),
    aliasOwners: locations.slice(paths.length + roots.length),
  };
}

function assertOutsideInstallations(directory: Directory, installations: Directory[], aliasOwners: Directory[], forNewChild: boolean): void {
  const includesAlias = !forNewChild && aliasOwners.some(owner => contains(directory, owner));
  if (includesAlias || installations.some(trusted => contains(trusted, directory) || (!forNewChild && contains(directory, trusted)))) {
    throw new Error('SRT writable paths must be separate from trusted Artipod, Node.js and system runtime installations');
  }
}

/** A common parent may hold a new private child alongside an installation. Granting that parent would include both. */
export async function assertSrtWritablePath(path: string, options: { forNewChild?: boolean } = {}): Promise<void> {
  const { writable: [directory], installations, aliasOwners } = await inspectWritablePaths([path]);
  assertOutsideInstallations(directory, installations, aliasOwners, options.forNewChild === true);
}

export async function assertSrtSessionPaths(workspace: string, scratch: string): Promise<void> {
  const { writable: [pod, control], installations, aliasOwners } = await inspectWritablePaths([workspace, scratch]);
  assertOutsideInstallations(pod, installations, aliasOwners, false);
  assertOutsideInstallations(control, installations, aliasOwners, false);
  if (contains(pod, control) || contains(control, pod)) {
    throw new Error('SRT control files must live outside the pod workspace in a separate directory.');
  }
}
