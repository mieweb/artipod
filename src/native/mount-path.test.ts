import { readFile, realpath } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { linuxFilesystemPath, readLinuxFilesystemPath } from './mount-path.js';

const row = (id: number, parent: number, device: string, root: string, at: string) =>
  `${id} ${parent} ${device} ${root} ${at} rw,relatime - ext4 /dev/mock rw`;

it('maps subtree bind mounts into the same filesystem coordinates as their source', () => {
  const mounts = [
    row(10, 1, '8:1', '/', '/'),
    row(11, 10, '8:2', '/', '/software'),
    row(12, 10, '8:2', '/sdk/lib', '/alias'),
    row(13, 12, '0:99', '/', '/alias/cache'),
  ].join('\n');
  expect(linuxFilesystemPath('/alias/feature/main.js', mounts, '12')).toEqual(
    linuxFilesystemPath('/software/sdk/lib/feature/main.js', mounts, '11'));
  expect(linuxFilesystemPath('/alias', mounts)).toEqual({ device: '8:2', path: '/sdk/lib' });
  expect(linuxFilesystemPath('/alias/cache/file', mounts)).toEqual({ device: '0:99', path: '/file' });
  expect(linuxFilesystemPath('/alias-other', mounts)).toEqual({ device: '8:1', path: '/alias-other' });
});

it('decodes pathname escapes exactly once', () => {
  const mounts = row(20, 1, '8:3', String.raw`/a\040b\134040`, String.raw`/space\040mount`);
  expect(linuxFilesystemPath('/space mount/note', mounts)).toEqual({ device: '8:3', path: String.raw`/a b\040/note` });
});

it('resolves ordinary paths on hosts with namespace-handle mounts', () => {
  const mounts = [
    row(10, 1, '8:1', '/', '/'),
    '11 10 0:4 net:[4026531840] /run/docker/netns/default rw - nsfs nsfs rw',
    '12 10 0:5 / /proc rw - proc proc rw',
  ].join('\n');
  for (const id of [undefined, '12']) {
    expect(linuxFilesystemPath('/proc/42/status', mounts, id)).toEqual({ device: '0:5', path: '/42/status' });
  }
  for (const id of [undefined, '11']) {
    expect(() => linuxFilesystemPath('/run/docker/netns/default', mounts, id)).toThrow(/selected Linux mount/);
  }
});

it('uses the open file mount ID to choose the visible mount when an overmount hides a child', () => {
  const mounts = [
    row(10, 1, '8:1', '/', '/'),
    row(11, 10, '8:2', '/older', '/alias'),
    row(12, 11, '8:3', '/older-child', '/alias/deep'),
    row(13, 11, '8:4', '/current', '/alias'),
  ].join('\n');
  expect(() => linuxFilesystemPath('/alias/deep/file', mounts)).toThrow(/Ambiguous/);
  expect(linuxFilesystemPath('/alias/deep/file', mounts, '13')).toEqual({ device: '8:4', path: '/current/deep/file' });
  expect(() => linuxFilesystemPath('/elsewhere', mounts, '13')).toThrow(/Cannot match/);
});

it.runIf(process.platform === 'linux')('matches an opened procfs file to its containing mount', async () => {
  const file = await realpath('/proc/self/status');
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  expect(await readLinuxFilesystemPath(file, mounts)).toEqual(linuxFilesystemPath(file, mounts));
});
