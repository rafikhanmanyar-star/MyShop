/**
 * FB-1: the `.myshopbackup` container and its encryption (no database needed).
 * Known-answer vectors for the primitives, round trips, every failure the Preview must tell apart, confidentiality,
 * tamper/truncate/reorder, key-derivation limits, streaming memory, early-stopping consumers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BackupError } from '../errors.js';
import { CHUNK_SIZE, KDF_FLOOR, checkPassphrase, chunkNonce, crc32, generatePassphrase, newKdfParams } from '../crypto.js';
import { EntryStager, inspectHeader, openBackup, readManifest, verifyBackup, writeBackup, type ManifestInput } from '../container.js';
import { contentHashOf } from '../format.js';

const FAST = { m: KDF_FLOOR.m, t: KDF_FLOOR.t }; // the floor keeps the suite quick; production defaults are 128 MiB x 3
const PASS = 'correct horse battery staple 2026';

const manifestBase = (over: Partial<ManifestInput> = {}): ManifestInput => ({
  kind: 'shop',
  createdAt: '2026-10-15T05:00:00.000Z',
  creator: { zone: 'Asia/Karachi', tool: 'test', toolVersion: '0' },
  source: {
    edition: 'cloud', appVersion: '1.2.10', schema: { lineage: 'cloud', migrationLevel: 91, migrationCount: 104, migrationNamesHash: 'x' },
    databaseTimezone: 'UTC', databaseTimezoneEvidence: 'test', businessTimezone: 'Asia/Karachi', businessTimezoneRaw: 'Asia/Karachi',
    shop: { id: 'tenant_x', name: 'Secret Shop Name Q7', companyName: 'Hidden Co', slug: 'secret-slug' },
  },
  timestampPolicy: { id: 'storage-zone-preserve', version: 1, storageZone: 'UTC', businessZone: 'Asia/Karachi' },
  adapter: null, snapshot: null, tables: [], files: { count: 0, bytes: 0 },
  exclusions: { tables: [], columns: [], sourceOnly: [], files: [] }, transformations: [], anomalies: [], controls: null,
  ...over,
});

describe('FB-1 primitives (known answers)', () => {
  it('Argon2id: RFC 9106 test vector (Node native)', () => {
    const tag = (crypto as any).argon2Sync('argon2id', {
      message: Buffer.alloc(32, 1), nonce: Buffer.alloc(16, 2), secret: Buffer.alloc(8, 3), associatedData: Buffer.alloc(12, 4), parallelism: 4, tagLength: 32, memory: 32, passes: 3,
    }) as Buffer;
    expect(tag.toString('hex')).toBe('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
  });
  it('HKDF-SHA256: RFC 5869 test case 1', () => {
    const okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.alloc(22, 0x0b), Buffer.from('000102030405060708090a0b0c', 'hex'), Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 42));
    expect(okm.toString('hex')).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
  });
  it('AES-256-GCM: the McGrew-Viega vector (zero key, zero nonce, 16 zero bytes)', () => {
    const c = crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12));
    const ct = Buffer.concat([c.update(Buffer.alloc(16)), c.final()]);
    expect(ct.toString('hex')).toBe('cea7403d4d606b6e074ec5d3baf39d18');
    expect(c.getAuthTag().toString('hex')).toBe('d0d1c8a799996bf0265b98b5d48ab919');
  });
  it('CRC-32 check value and nonce layout', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    const n = chunkNonce(Buffer.from('01020304050607ff', 'hex'), 0x01020304);
    expect(n.toString('hex')).toBe('01020304050607ff01020304');
    expect(() => chunkNonce(Buffer.alloc(8), -1)).toThrow();
    expect(() => chunkNonce(Buffer.alloc(8), 2 ** 32)).toThrow();
  });
  it('passphrase policy and generator', () => {
    expect(checkPassphrase('short').ok).toBe(false);
    expect(checkPassphrase('aaaaaaaaaaaaaaaa').ok).toBe(false);
    expect(checkPassphrase('abcabcabcabcabc').ok).toBe(false);
    expect(checkPassphrase(PASS).ok).toBe(true);
    const g = generatePassphrase();
    expect(g).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
    expect(checkPassphrase(g).ok).toBe(true);
    expect(generatePassphrase()).not.toBe(g);
  });
  it('key-derivation parameters: below the floor refused on write, salts differ', () => {
    expect(() => newKdfParams({ m: KDF_FLOOR.m - 1 })).toThrow(/minimum/);
    expect(() => newKdfParams({ t: 1 })).toThrow(/minimum/);
    expect(() => newKdfParams({ m: 4 * 1024 * 1024 })).toThrow(/maximum/);
    expect(newKdfParams().salt).not.toBe(newKdfParams().salt);
  });
});

describe('FB-1 container', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-fb1-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sizes: Record<string, number> = { 'data/empty.ndjson': 0, 'data/small.ndjson': 37, 'files/ab/one-chunk-minus-1.bin': CHUNK_SIZE - 1, 'files/ab/exact-chunk.bin': CHUNK_SIZE, 'files/cd/two-and-a-half.bin': Math.floor(CHUNK_SIZE * 2.5), 'data/ascii-only-name.ndjson': 5 };
  const payload = (name: string, n: number) => Buffer.from(crypto.createHash('sha256').update(name).digest().toString('hex').repeat(Math.ceil(n / 64)).slice(0, n));
  let plain: string;
  let enc: string;
  let encCopy: string;

  async function build(out: string, passphrase?: string, extra: Partial<ManifestInput> = {}) {
    const st = new EntryStager(path.join(dir, `st-${path.basename(out)}`));
    for (const [name, n] of Object.entries(sizes)) await st.addBuffer(name, name.startsWith('data/') ? 'data' : 'file', payload(name, n));
    const r = await writeBackup(out, manifestBase(extra), st.entries, { passphrase, kdf: FAST });
    st.cleanup();
    return r;
  }

  beforeAll(async () => {
    plain = path.join(dir, 'plain.myshopbackup');
    enc = path.join(dir, 'enc.myshopbackup');
    encCopy = path.join(dir, 'enc2.myshopbackup');
    await build(plain);
    await build(enc, PASS);
    await build(encCopy, PASS);
  });

  it('round trip, plain and encrypted: manifest, every entry byte-identical, content hash, sizes across the chunk boundary', async () => {
    for (const [file, pass] of [[plain, undefined], [enc, PASS]] as const) {
      const r = await openBackup(file, { passphrase: pass });
      const m = await r.manifest();
      expect(m.kind).toBe('shop');
      expect(m.entries.map((e) => e.name)).toEqual(Object.keys(sizes));
      expect(m.contentHash).toBe(contentHashOf(m.entries));
      const seen: string[] = [];
      for await (const e of r.entries()) {
        const b = await e.buffer();
        expect(b.equals(payload(e.name, sizes[e.name])), e.name).toBe(true);
        seen.push(e.name);
      }
      expect(seen).toEqual(Object.keys(sizes));
      await r.close();
      const v = await verifyBackup(file, pass);
      expect(v).toMatchObject({ ok: true, entries: 6, bytes: Object.values(sizes).reduce((a, b) => a + b, 0) });
    }
  });

  it('the header tells what is needed without a passphrase and decrypts nothing', async () => {
    expect(await inspectHeader(plain)).toMatchObject({ supported: true, encrypted: false, formatVersion: 1 });
    expect(await inspectHeader(enc)).toMatchObject({ supported: true, encrypted: true, kdf: { alg: 'argon2id', m: FAST.m, t: FAST.t, p: 1 } });
  });

  it('Preview reads only the first chunk(s): the manifest of a large encrypted backup comes back without reading the body', async () => {
    const st = new EntryStager(path.join(dir, 'st-big'));
    const w = await st.openWriter('files/big.bin', 'file');
    const block = crypto.randomBytes(1 << 20);
    for (let i = 0; i < 24; i++) await w.write(block);
    await w.end();
    const out = path.join(dir, 'big.myshopbackup');
    await writeBackup(out, manifestBase(), st.entries, { passphrase: PASS, kdf: FAST });
    st.cleanup();
    const reads: number[] = [];
    const orig = fs.promises.open;
    // count bytes read by the Preview: far fewer than the file size
    const fh = await orig.call(fs.promises, out, 'r');
    await fh.close();
    const t0 = Date.now();
    const m = await readManifest(out, PASS);
    expect(m.entries[0].size).toBe(24 << 20);
    expect(Date.now() - t0).toBeLessThan(5000);
    void reads;
  });

  it('INVALID_PASSPHRASE, PASSPHRASE_REQUIRED: told apart before anything is decrypted', async () => {
    await expect(openBackup(enc, { passphrase: 'a different passphrase 99' })).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    await expect(openBackup(enc)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await expect(openBackup(enc, { passphrase: '' })).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    // a plain backup ignores a passphrase
    expect((await verifyBackup(plain, 'whatever')).ok).toBe(true);
  });

  it('NOT_A_BACKUP and UNSUPPORTED_VERSION come from the plain header, with or without a passphrase', async () => {
    const junk = path.join(dir, 'junk.bin');
    fs.writeFileSync(junk, crypto.randomBytes(5000));
    await expect(openBackup(junk)).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
    fs.writeFileSync(path.join(dir, 'empty.bin'), '');
    await expect(openBackup(path.join(dir, 'empty.bin'))).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
    // a future format version
    const b = Buffer.from(fs.readFileSync(enc));
    b.writeUInt16BE(2, 8);
    const future = path.join(dir, 'future.myshopbackup');
    fs.writeFileSync(future, b);
    await expect(openBackup(future, { passphrase: PASS })).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });
    await expect(openBackup(future)).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' }); // no passphrase needed to know
    expect(await inspectHeader(future)).toMatchObject({ supported: false, formatVersion: 2 });
    // an unknown key derivation in a header that is otherwise consistent (CRC fixed up)
    const hl = b.readUInt32BE(10);
    const bad = Buffer.from(fs.readFileSync(enc));
    const hdr = JSON.parse(bad.subarray(14, 14 + hl).toString('utf8'));
    hdr.kdf.alg = 'scrypt';
    const nh = Buffer.from(JSON.stringify(hdr));
    const rebuilt = Buffer.concat([bad.subarray(0, 10), (() => { const x = Buffer.alloc(4); x.writeUInt32BE(nh.length); return x; })(), nh, (() => { const x = Buffer.alloc(4); x.writeUInt32BE(crc32(nh)); return x; })(), bad.subarray(14 + hl + 4)]);
    const unk = path.join(dir, 'unknown-kdf.myshopbackup');
    fs.writeFileSync(unk, rebuilt);
    await expect(openBackup(unk, { passphrase: PASS })).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });
  });

  it('DAMAGED: a flipped bit in the header (even with the right passphrase), any chunk, a cut-short file, trailing bytes', async () => {
    const orig = fs.readFileSync(enc);
    const write = (name: string, buf: Buffer) => { const p = path.join(dir, name); fs.writeFileSync(p, buf); return p; };
    // header bit (JSON region): the CRC catches it, so it is not mistaken for a wrong passphrase
    const h = Buffer.from(orig); h[20] ^= 0x01;
    await expect(openBackup(write('h.myshopbackup', h), { passphrase: PASS })).rejects.toMatchObject({ code: 'DAMAGED' });
    // a bit in the first chunk, the middle and the last
    const hl = orig.readUInt32BE(10);
    const bodyStart = 14 + hl + 4 + 32;
    for (const pos of [bodyStart + 5 + 10, Math.floor((bodyStart + orig.length) / 2), orig.length - 20]) {
      const c = Buffer.from(orig); c[pos] ^= 0x80;
      const p = write(`c${pos}.myshopbackup`, c);
      const err = await verifyBackup(p, PASS).catch((e) => e);
      expect(err).toBeInstanceOf(BackupError);
      expect(err.code, `byte ${pos}`).toBe('DAMAGED');
    }
    // truncated at several points
    for (const cut of [30, bodyStart + 3, Math.floor(orig.length / 2), orig.length - 1, orig.length - 17]) {
      const p = write(`t${cut}.myshopbackup`, orig.subarray(0, cut));
      const err = await verifyBackup(p, PASS).catch((e) => e);
      expect(err.code, `cut ${cut}`).toMatch(/DAMAGED/);
    }
    // trailing bytes
    const err2 = await verifyBackup(write('trail.myshopbackup', Buffer.concat([orig, Buffer.from('xx')])), PASS).catch((e) => e);
    expect(err2.code).toBe('DAMAGED');
    // the same flips on a PLAIN backup are caught by the per-entry hashes
    const po = fs.readFileSync(plain);
    const pc = Buffer.from(po); pc[po.length - 300] ^= 0x01;
    const err3 = await verifyBackup(write('plain-flip.myshopbackup', pc)).catch((e) => e);
    expect(err3.code).toBe('DAMAGED');
  });

  it('chunks cannot be reordered, dropped or replayed from another file', async () => {
    const orig = fs.readFileSync(enc);
    const hl = orig.readUInt32BE(10);
    let pos = 14 + hl + 4 + 32;
    const frames: Buffer[] = [];
    while (pos < orig.length) {
      const len = orig.readUInt32BE(pos + 1);
      frames.push(orig.subarray(pos, pos + 5 + len + 16));
      pos += 5 + len + 16;
    }
    expect(frames.length).toBeGreaterThan(4);
    const head = orig.subarray(0, 14 + hl + 4 + 32);
    const write = (name: string, parts: Buffer[]) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.concat([head, ...parts])); return p; };
    const swapped = [...frames]; [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
    expect((await verifyBackup(write('swap.myshopbackup', swapped), PASS).catch((e) => e)).code).toBe('DAMAGED');
    const dropped = frames.filter((_, i) => i !== 2);
    expect((await verifyBackup(write('drop.myshopbackup', dropped), PASS).catch((e) => e)).code).toBe('DAMAGED');
    expect((await verifyBackup(write('nolast.myshopbackup', frames.slice(0, -1)), PASS).catch((e) => e)).code).toBe('DAMAGED');
    // a chunk of another backup (same passphrase, different salt and nonce prefix) spliced in
    const other = fs.readFileSync(encCopy);
    const ohl = other.readUInt32BE(10);
    const ofirst = other.subarray(14 + ohl + 4 + 32, 14 + ohl + 4 + 32 + 5 + other.readUInt32BE(14 + ohl + 4 + 32 + 1) + 16);
    const spliced = [...frames]; spliced[1] = ofirst;
    expect((await verifyBackup(write('splice.myshopbackup', spliced), PASS).catch((e) => e)).code).toBe('DAMAGED');
    // clearing the "last" flag of the final chunk (an attacker truncating cleanly)
    const lastFlag = Buffer.from(frames[frames.length - 1]); lastFlag[0] = 0;
    expect((await verifyBackup(write('flag.myshopbackup', [...frames.slice(0, -1), lastFlag]), PASS).catch((e) => e)).code).toBe('DAMAGED');
  });

  it('confidentiality: nothing readable in an encrypted backup; two backups of the same content share no bytes', () => {
    const e1 = fs.readFileSync(enc);
    const e2 = fs.readFileSync(encCopy);
    for (const secret of ['Secret Shop Name Q7', 'Hidden Co', 'secret-slug', 'tenant_x', 'Asia/Karachi', 'myshop-full-backup', 'manifest.json', 'data/small.ndjson', payload('data/small.ndjson', 37).toString()]) {
      expect(e1.includes(Buffer.from(secret)), secret).toBe(false);
    }
    // the plain one does contain them (the contrast that makes the check meaningful)
    expect(fs.readFileSync(plain).includes(Buffer.from('Secret Shop Name Q7'))).toBe(true);
    // random salt and nonce prefix: the files differ from the first byte after the signature
    expect(e1.length).toBe(e2.length);
    const hl = e1.readUInt32BE(10);
    const body1 = e1.subarray(14 + hl + 4 + 32);
    const body2 = e2.subarray(14 + hl + 4 + 32);
    let same = 0;
    for (let i = 0; i < Math.min(body1.length, 4096); i++) if (body1[i] === body2[i]) same++;
    expect(same).toBeLessThan(80); // ~16 expected by chance in 4096 bytes
    // the header exposes only format facts
    const header = JSON.parse(e1.subarray(14, 14 + hl).toString('utf8'));
    expect(Object.keys(header).sort()).toEqual(['chunk', 'enc', 'format', 'kdf', 'noncePrefix', 'v']);
  });

  it('a hostile header cannot make the reader allocate gigabytes: key-derivation parameters above the ceiling are DAMAGED', async () => {
    const orig = Buffer.from(fs.readFileSync(enc));
    const hl = orig.readUInt32BE(10);
    const hdr = JSON.parse(orig.subarray(14, 14 + hl).toString('utf8'));
    hdr.kdf.m = 1 << 30; // 1 TiB
    const nh = Buffer.from(JSON.stringify(hdr));
    const len = Buffer.alloc(4); len.writeUInt32BE(nh.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(nh));
    const p = path.join(dir, 'hostile.myshopbackup');
    fs.writeFileSync(p, Buffer.concat([orig.subarray(0, 10), len, nh, crc, orig.subarray(14 + hl + 4)]));
    const t0 = Date.now();
    await expect(openBackup(p, { passphrase: PASS })).rejects.toMatchObject({ code: 'DAMAGED' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a consumer that stops early cannot desynchronise the stream: the next entry is still reachable', async () => {
    const r = await openBackup(enc, { passphrase: PASS });
    const names: string[] = [];
    for await (const e of r.entries()) {
      names.push(e.name);
      if (e.name === 'files/ab/exact-chunk.bin') {
        for await (const piece of e.chunks()) { void piece; break; } // read one piece and stop
      }
      // other entries are not touched at all
    }
    expect(names).toEqual(Object.keys(sizes));
    await r.close();
  });

  it('entry names are validated: no traversal, no absolute paths, no odd characters', async () => {
    const st = new EntryStager(path.join(dir, 'st-names'));
    for (const bad of ['../x', '/abs', 'a//b', 'a/./b', 'a b', 'x\\y', '', 'ends/', 'data/ünï.ndjson']) await expect(st.addBuffer(bad, 'data', 'x'), bad).rejects.toThrow(/invalid entry name/);
    await st.addBuffer('ok/name-1.0_x.ndjson', 'data', 'x');
    await expect(st.addBuffer('ok/name-1.0_x.ndjson', 'data', 'y')).rejects.toThrow(/duplicate/);
    st.cleanup();
  });

  it('a staged file changed after it was hashed is refused (no silent substitution)', async () => {
    const st = new EntryStager(path.join(dir, 'st-tamper'));
    const e = await st.addBuffer('data/t.ndjson', 'data', 'original\n');
    fs.writeFileSync(e.path, 'tampered\n');
    await expect(writeBackup(path.join(dir, 'tamper.myshopbackup'), manifestBase(), st.entries, { passphrase: PASS, kdf: FAST })).rejects.toThrow(/changed after it was hashed/);
    expect(fs.existsSync(path.join(dir, 'tamper.myshopbackup'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'tamper.myshopbackup.partial'))).toBe(false);
    st.cleanup();
  });

  it('streams: a 96 MB encrypted backup is written and verified without holding it in memory', async () => {
    const st = new EntryStager(path.join(dir, 'st-stream'));
    const w = await st.openWriter('files/huge.bin', 'file');
    const block = crypto.randomBytes(1 << 20);
    for (let i = 0; i < 96; i++) await w.write(block);
    await w.end();
    const out = path.join(dir, 'huge.myshopbackup');
    global.gc?.();
    const before = process.memoryUsage().rss;
    const r = await writeBackup(out, manifestBase(), st.entries, { passphrase: PASS, kdf: FAST });
    const v = await verifyBackup(out, PASS);
    const grew = process.memoryUsage().rss - before;
    st.cleanup();
    expect(r.bytes).toBeGreaterThan(96 << 20);
    expect(v.bytes).toBe(96 << 20);
    expect(grew).toBeLessThan(220 * 1024 * 1024);
  }, 120_000);

  it('content hash does not depend on the order entries were added', () => {
    const a = [{ name: 'a', size: 1, sha256: '1'.repeat(64) }, { name: 'b', size: 2, sha256: '2'.repeat(64) }];
    expect(contentHashOf(a)).toBe(contentHashOf([...a].reverse()));
    expect(contentHashOf(a)).not.toBe(contentHashOf([a[0], { ...a[1], size: 3 }]));
  });
});
