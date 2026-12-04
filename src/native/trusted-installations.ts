import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface RuntimeManifest {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

export interface TrustedSrtInstallations {
  /** Code and resolution directories whose contents must stay outside writable paths. */
  roots: string[];
  /** A writable path containing one of these directories could replace a launcher or link. */
  aliasOwners: string[];
}

/** Trusted host code and resolver directories used by Artipod and its native supervisor. */
export async function trustedSrtInstallations(): Promise<TrustedSrtInstallations> {
  const trusted = new Set<string>();
  const aliasOwners = new Set<string>();
  const canonical = new Map<string, string | undefined>();
  async function existing(path: string): Promise<string | undefined> {
    if (canonical.has(path)) return canonical.get(path);
    let resolved: string | undefined;
    try { resolved = await fs.realpath(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    canonical.set(path, resolved);
    return resolved;
  }

  // realpath alone forgets where a package-manager or toolchain link lives.
  // Retain the directories owning intermediate links as well as their targets.
  const inspectedAliases = new Set<string>();
  async function protectAliasOwners(path: string, target: string): Promise<void> {
    if (resolve(path) === target) return;
    for (let current = resolve(path); dirname(current) !== current; current = dirname(current)) {
      if (inspectedAliases.has(current)) break;
      inspectedAliases.add(current);
      let link: string;
      try { link = await fs.readlink(current); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EINVAL') continue;
        throw error;
      }
      aliasOwners.add(await fs.realpath(dirname(current)));
      const next = resolve(dirname(current), link);
      await protectAliasOwners(next, await fs.realpath(next));
    }
  }

  // Protect the directory containing an executable alias as well as the
  // directory that owns the real executable. npm bin links may live outside
  // the physical package, and Node distributions can use external dylibs.
  async function protectFile(path: string, required = false, owners = trusted): Promise<void> {
    const target = await existing(path);
    if (!target) {
      if (required) throw new Error(`Cannot locate trusted SRT runtime file: ${path}`);
      return;
    }
    await protectAliasOwners(path, target);
    owners.add(await fs.realpath(dirname(path)));
    owners.add(dirname(target));
  }

  await protectFile(process.execPath, true);
  const entry = process.argv[1];
  const evalMode = process.execArgv.some(arg => ['-e', '--eval', '-p', '--print'].includes(arg) ||
    arg.startsWith('--eval=') || arg.startsWith('--print='));
  let shim: string | undefined;
  if (entry && isAbsolute(entry) && !evalMode) {
    await protectFile(entry, true, aliasOwners);
    const actual = await fs.realpath(entry);
    const manifest = join(dirname(actual), 'package.json');
    if (await existing(manifest)) {
      if (JSON.parse(await fs.readFile(manifest, 'utf8')).name === 'artipod') shim = dirname(actual);
    }
  }

  const platformRoots = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/lib', '/usr/libexec', '/usr/share'];
  const platformFiles = ['/bin/bash', '/bin/sh', '/bin/chmod', '/usr/bin/script'];
  if (process.platform === 'darwin') {
    platformRoots.push('/System/Library', '/Library/Developer/CommandLineTools');
    platformFiles.push('/bin/df', '/usr/bin/sandbox-exec', '/usr/bin/plutil', '/usr/bin/hdiutil', '/usr/sbin/diskutil');
  } else {
    platformRoots.push('/lib', '/lib64', '/usr/lib64', '/etc/alternatives');
    platformFiles.push('/etc/ld.so.cache', '/usr/sbin/dmsetup', '/usr/sbin/tune2fs');
    for (const command of ['bwrap', 'rg', 'socat']) {
      for (const bin of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) platformFiles.push(join(bin, command));
    }
  }
  const node = await fs.realpath(process.execPath);
  platformRoots.push(join(dirname(node), '..', 'lib'));
  const report = process.report.getReport() as { sharedObjects?: string[] };
  for (const library of report.sharedObjects ?? []) {
    if (isAbsolute(library)) platformFiles.push(library);
  }
  for (const path of platformFiles) await protectFile(path);
  for (const path of platformRoots) {
    const target = await existing(path);
    if (target) {
      await protectAliasOwners(path, target);
      trusted.add(target);
    }
  }

  // Resolve each dependency from the physical package that imports it. A
  // source checkout, npm link, or pnpm dependency may point outside every
  // node_modules directory encountered so far. Reading manifests also works
  // for import-only packages that hide package.json through their exports.
  const core = fileURLToPath(new URL('../../', import.meta.url));
  const sdk = fileURLToPath(new URL('../', import.meta.resolve('@anthropic-ai/sandbox-runtime')));
  const pending = [await fs.realpath(core), await fs.realpath(sdk)];
  if (shim) pending.push(shim);
  const visited = new Set<string>();
  for (const root of pending) {
    if (visited.has(root)) continue;
    visited.add(root);
    trusted.add(root);
    const file = join(root, 'package.json');
    const manifest: RuntimeManifest = JSON.parse(await fs.readFile(file, 'utf8'));
    // Manifest names can also be Node builtins (e.g. the npm buffer package).
    // Ask for ordinary bare-package lookup directories, which are shared by
    // bare specifiers even when this particular name has a builtin shortcut.
    const lookupDirectories = createRequire(file).resolve.paths('@artipod/core');
    if (!lookupDirectories) throw new Error(`Cannot inspect Node module search paths for ${root}`);
    const names = new Set([
      ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);
    for (const name of names) {
      if (isAbsolute(name) || name.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error(`Invalid runtime dependency in ${file}`);
      }
      let found = false;
      for (const lookup of lookupDirectories) {
        const directory = await existing(lookup);
        if (!directory) continue;
        await protectAliasOwners(lookup, directory);
        trusted.add(directory);
        const candidate = join(directory, name);
        const packageRoot = await existing(candidate);
        if (!packageRoot) continue;
        await protectAliasOwners(candidate, packageRoot);
        pending.push(packageRoot);
        found = true;
        break;
      }
      const optional = Object.hasOwn(manifest.optionalDependencies ?? {}, name) ||
        (manifest.peerDependenciesMeta?.[name]?.optional === true && !Object.hasOwn(manifest.dependencies ?? {}, name));
      if (!found && !optional) throw new Error(`Cannot locate required runtime dependency ${name} from ${root}`);
    }
  }
  return { roots: [...trusted], aliasOwners: [...aliasOwners] };
}
