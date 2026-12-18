/**
 * OCI unit tests: tar indexer (ustar/PAX/whiteouts), digests, gzip, cipher
 * round-trip + tamper rejection, blob store immutability + verification.
 * All fixtures are crafted in-test — no network, no docker.
 */
import { describe, expect, it } from 'vitest';
import { configure, InMemory, fs as zfs, umount } from '@zenfs/core';
import { sha256, verifyDigest, isDigest } from './digest.js';
import { gunzip, isGzip } from './gzip.js';
import { indexTar, tarPayloadBounds, whiteoutTarget, writeTar } from './tar.js';
import { decryptBlob, encryptBlob, generateBlobKey, isEncryptedBlob } from './cipher.js';
import { OciStore } from './store.js';
import { makeTar, gzipBytes } from './test-fixtures.js';

const text = (s: string) => new TextEncoder().encode(s);

describe('digest', () => {
  it('hashes and verifies; tampering is refused', async () => {
    const digest = await sha256(text('hello'));
    expect(isDigest(digest)).toBe(true);
    await verifyDigest(text('hello'), digest);
    await expect(verifyDigest(text('hell0'), digest)).rejects.toThrow(/tampered/);
  });
});

describe('gzip', () => {
  it('round-trips through CompressionStream and detects magic', async () => {
    const raw = text('artipod '.repeat(1000));
    const zipped = await gzipBytes(raw);
    expect(isGzip(zipped)).toBe(true);
    expect(isGzip(raw)).toBe(false);
    expect(await gunzip(zipped)).toEqual(raw);
  });
});

describe('tar indexer', () => {
  // These are isolated numeric fields, independent of any archive loop.
  const sizeField = (digits: string) => text(digits.padEnd(12, '\0'));

  it('decodes padded octal and positive GNU binary sizes, including empty and non-aligned members', () => {
    expect(tarPayloadBounds(sizeField(''), undefined, 0)).toEqual({ size: 0, paddedSize: 0 });
    expect(tarPayloadBounds(sizeField(' 1001'), '', 1024)).toEqual({ size: 513, paddedSize: 1024 });
    const binary = new Uint8Array(12);
    binary[0] = 0x80;
    binary[10] = 2;
    expect(tarPayloadBounds(binary, undefined, 512)).toEqual({ size: 512, paddedSize: 512 });
  });

  it('rejects negative, non-octal and imprecise binary fields before applying an override', () => {
    const negative = new Uint8Array(12).fill(0xff);
    const oversized = new Uint8Array(12);
    oversized[0] = 0x80;
    oversized[5] = 0x20; // 2^53
    for (const field of [sizeField('-1'), sizeField('18'), sizeField('7x'), sizeField('7\0x'), negative, oversized]) {
      expect(() => tarPayloadBounds(field, '1', 512)).toThrow(/size/);
    }
  });

  it('requires precise decimal PAX sizes and space for the whole padded payload', () => {
    for (const value of ['-1', '1x', '2.0', '1e3', '9007199254740992']) {
      expect(() => tarPayloadBounds(sizeField('0'), value, 1024)).toThrow(/PAX size/);
    }
    expect(tarPayloadBounds(sizeField('0'), '513', 1024)).toEqual({ size: 513, paddedSize: 1024 });
    expect(() => tarPayloadBounds(sizeField('1001'), undefined, 512)).toThrow(/payload/);
    expect(() => tarPayloadBounds(sizeField('0'), '513', 1023)).toThrow(/padding/);
  });

  it('rejects incomplete OCI tar headers in both indexing modes', () => {
    const bytes = new TextEncoder().encode('opaque volume contents');
    expect(() => indexTar(bytes)).toThrow('Truncated tar header');
    expect(() => indexTar(bytes, { rejectUnsupportedTypes: true })).toThrow('Truncated tar header');
  });

  it.each([false, true])('keeps the next header aligned after an ordinary PAX size override (strict=%s)', strict => {
    const tar = makeTar([
      { path: 'PaxHeader', typeflag: 'x', content: '9 size=3\n' },
      { path: 'one', headerSize: 0, content: 'abc' },
      { path: 'two', content: 'next' },
    ]);
    const entries = indexTar(tar, { rejectUnsupportedTypes: strict });
    expect(entries.map(entry => [entry.path, entry.size])).toEqual([['/one', 3], ['/two', 4]]);
  });

  it('indexes files, dirs, symlinks, hardlinks with correct offsets', async () => {
    const tar = makeTar([
      { path: 'etc/', type: 'dir' },
      { path: 'etc/os-release', content: 'NAME=artipod\n' },
      { path: 'bin/busybox', content: 'ELFBUSYBOX' },
      { path: 'bin/sh', type: 'hardlink', linkTarget: 'bin/busybox' },
      { path: 'etc/alias', type: 'symlink', linkTarget: 'os-release' },
    ]);
    const entries = indexTar(tar);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    expect(byPath.get('/etc')?.type).toBe('dir');
    const os = byPath.get('/etc/os-release')!;
    expect(os.type).toBe('file');
    expect(new TextDecoder().decode(tar.subarray(os.offset, os.offset + os.size))).toBe('NAME=artipod\n');
    expect(byPath.get('/bin/sh')).toMatchObject({ type: 'hardlink', linkTarget: '/bin/busybox' });
    expect(byPath.get('/etc/alias')).toMatchObject({ type: 'symlink', linkTarget: 'os-release' });
  });

  it('handles PAX long paths', () => {
    const longPath = `deep/${'x'.repeat(120)}/name.txt`;
    const tar = makeTar([{ path: longPath, content: 'long', pax: true }]);
    const entries = indexTar(tar);
    expect(entries.find((e) => e.path === `/${longPath}`)).toMatchObject({ type: 'file', size: 4 });
  });

  it.each(['x'.repeat(101), `${'目标/'.repeat(25)}end`])('writes long link targets losslessly with byte-counted PAX records: %s', linkTarget => {
    const path = `/${'é'.repeat(70)}/link`;
    const tar = writeTar([
      { path, type: 'symlink', linkTarget },
      { path: '/hardlink', type: 'hardlink', linkTarget: `/${linkTarget}` },
      { path: '/after', type: 'file', content: text('after links') },
    ]);
    // Both overrides share a header. Their byte lengths must delimit the next
    // record correctly even when the path/target contain multibyte characters.
    expect(tar[156]).toBe('x'.charCodeAt(0));
    const entries = indexTar(tar);
    expect(entries[0]).toMatchObject({ path, type: 'symlink', linkTarget });
    expect(entries[1]).toMatchObject({ path: '/hardlink', type: 'hardlink', linkTarget: `/${linkTarget}` });
    expect(entries[2]).toMatchObject({ path: '/after', type: 'file', size: 11 });
    expect(new TextDecoder().decode(tar.subarray(entries[2].offset, entries[2].offset + entries[2].size))).toBe('after links');
  });

  it('recognizes whiteout markers', () => {
    expect(whiteoutTarget('/app/.wh.config.json')).toEqual({ kind: 'delete', target: '/app/config.json' });
    expect(whiteoutTarget('/app/.wh..wh..opq')).toEqual({ kind: 'opaque', dir: '/app' });
    expect(whiteoutTarget('/app/regular.txt')).toBeNull();
  });
});

describe('cipher (chunked AES-256-GCM)', () => {
  it('round-trips with dual digests; tampering fails authentication', async () => {
    const key = await generateBlobKey();
    const plaintext = crypto.getRandomValues(new Uint8Array(3 * 1024 + 17));
    const encrypted = await encryptBlob(plaintext, key, 1024); // multiple chunks
    expect(isEncryptedBlob(encrypted.bytes)).toBe(true);
    expect(encrypted.plaintextDigest).not.toBe(encrypted.ciphertextDigest);

    const decrypted = await decryptBlob(encrypted.bytes, key, encrypted.plaintextDigest);
    expect(decrypted).toEqual(plaintext);

    const tampered = encrypted.bytes.slice();
    tampered[tampered.length - 5] ^= 0xff;
    await expect(decryptBlob(tampered, key)).rejects.toThrow(/tampered|authentication/);
  });

  it('requires a complete authenticated chunk even for empty plaintext', async () => {
    const key = await generateBlobKey();
    const { bytes } = await encryptBlob(new Uint8Array(), key);
    expect(await decryptBlob(bytes, key)).toHaveLength(0);
    await expect(decryptBlob(bytes.subarray(0, -1), key)).rejects.toThrow('chunk table does not match');
    const trailing = new Uint8Array(bytes.length + 1);
    trailing.set(bytes);
    await expect(decryptBlob(trailing, key)).rejects.toThrow('chunk table does not match');
    await expect(encryptBlob(new Uint8Array(), key, 0)).rejects.toThrow('chunk size');
  });

  it('rejects a nonce count that disagrees with the declared plaintext and chunk sizes', async () => {
    const key = await generateBlobKey();
    const { bytes } = await encryptBlob(text('three'), key, 3);
    const headerStart = 12; // APODENC1 followed by the uint32 header length
    const headerLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(headerStart, headerStart + headerLength)));
    for (const nonces of [header.nonces.slice(1), [...header.nonces, header.nonces[0]]]) {
      const metadata = text(JSON.stringify({ ...header, nonces }));
      const body = bytes.subarray(headerStart + headerLength);
      const inconsistent = new Uint8Array(headerStart + metadata.length + body.length);
      inconsistent.set(bytes.subarray(0, headerStart));
      new DataView(inconsistent.buffer).setUint32(8, metadata.length);
      inconsistent.set(metadata, headerStart);
      inconsistent.set(body, headerStart + metadata.length);
      await expect(decryptBlob(inconsistent, key)).rejects.toThrow('chunk table does not match');
    }
  });
});

describe('OciStore', () => {
  async function freshStore(): Promise<OciStore> {
    try {
      umount('/');
    } catch {
      // first
    }
    await configure({ mounts: { '/': InMemory } });
    const store = new OciStore(zfs);
    await store.init();
    return store;
  }

  it('stores blobs immutably, verifies on read, rejects tampered writes', async () => {
    const store = await freshStore();
    const bytes = text('layer data');
    const digest = await store.putBlob(bytes);
    expect(await store.hasBlob(digest)).toBe(true);
    expect(await store.getBlob(digest)).toEqual(bytes);

    const wrong = await sha256(text('other'));
    await expect(store.putBlob(bytes, wrong)).rejects.toThrow(/mismatch/);

    // corrupt the stored file → read refuses
    await zfs.promises.writeFile(`/.artipod/oci/blobs/sha256/${digest.slice(7)}`, text('corrupted'));
    await expect(store.getBlob(digest)).rejects.toThrow(/tampered/);
  });

  it('persists refs + superblock across store re-instantiation (reload survival)', async () => {
    const store = await freshStore();
    const digest = await store.putBlob(text('manifest'));
    await store.putRef('docker.io/library/alpine:3.22', digest, 'application/vnd.oci.image.manifest.v1+json');
    const podId = store.getSuperblock().podId;

    // same zfs, new store instance = page reload
    const reloaded = new OciStore(zfs);
    await reloaded.init();
    expect(reloaded.getSuperblock().podId).toBe(podId);
    expect(await reloaded.getBlob(digest)).toEqual(text('manifest'));
    const refs = await reloaded.listRefs();
    expect(refs.map((r) => r.ref)).toEqual(['docker.io/library/alpine:3.22']);
  });

  it('encrypted pods store ciphertext yet stay plaintext-addressed', async () => {
    const store = await freshStore();
    await store.enableEncryption(await generateBlobKey());
    expect(store.getSuperblock().cipher).toBe('aes-256-gcm-chunked');

    const bytes = text('secret layer');
    const digest = await store.putBlob(bytes);
    expect(await store.getBlob(digest)).toEqual(bytes);

    // on disk: no plaintext under the plaintext digest, alias + ciphertext instead
    const names = (await zfs.promises.readdir('/.artipod/oci/blobs/sha256')) as string[];
    expect(names).toContain(`${digest.slice(7)}.alias`);
    expect(names).not.toContain(digest.slice(7));
    for (const name of names.filter((n) => !n.endsWith('.alias'))) {
      const raw = (await zfs.promises.readFile(`/.artipod/oci/blobs/sha256/${name}`)) as Uint8Array;
      expect(isEncryptedBlob(raw)).toBe(true);
      expect(new TextDecoder().decode(raw)).not.toContain('secret layer');
    }
  });
});
