/**
 * The `.myshopbackup` container (FB-1): a small plain header, then a body that is either plain or an AES-256-GCM
 * authenticated stream, holding a sequence of records:
 *
 *   file    = "MYSHOPBK" ‖ u16 formatVersion ‖ u32 headerLen ‖ header JSON ‖ u32 crc32(header JSON)
 *             ‖ [32-byte key check, encrypted files only] ‖ body
 *   body    = plain records, or chunks:  u8 last ‖ u32 cipherLen ‖ cipher ‖ 16-byte tag   (1 MiB of plaintext per chunk)
 *   record  = u8 type ‖ u16 nameLen ‖ name ‖ u64 size ‖ data      type 1 = manifest (always first), 2 = entry, 3 = end
 *
 * Everything is streamed: no entry is ever held whole in memory unless the caller asks for it. The manifest comes first so a
 * Preview reads only the first chunk(s); `verify()` reads everything and checks every size and SHA-256 and the content hash.
 * The reader separates four failures before and without trusting any content: not a backup, unsupported version, wrong
 * passphrase, damaged (see errors.ts).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BackupError, fail } from './errors.js';
import {
  CHUNK_SIZE, KEY_CHECK_LENGTH, TAG_LENGTH, crc32, deriveKeys, kdfWithinLimits, keyCheck, keyCheckMatches, newKdfParams, openChunk, sealChunk,
  type KdfParams,
} from './crypto.js';
import { FORMAT_VERSION, checkEntryName, contentHashOf, sha256Hex, validateManifest, type EntryInfo, type EntryKind, type Manifest } from './format.js';

const MAGIC = Buffer.from('MYSHOPBK', 'ascii');
const MAX_HEADER = 4096;
const MAX_MANIFEST = 64 * 1024 * 1024;
const MAX_NAME = 512;
const T_MANIFEST = 1;
const T_ENTRY = 2;
const T_END = 3;

export interface Header {
  format: 'myshopbackup';
  v: number;
  enc: 'aes-256-gcm' | 'none';
  chunk?: number;
  noncePrefix?: string;
  kdf?: KdfParams;
}

export interface HeaderInfo {
  /** The container is readable by this version of MyShop (format, cipher and key derivation are known). */
  supported: boolean;
  encrypted: boolean;
  formatVersion: number;
  kdf?: Pick<KdfParams, 'alg' | 'm' | 't' | 'p'>;
  sizeBytes: number;
}

// ---- writing ----------------------------------------------------------------------------------------------------------------------------

export interface StagedEntry extends EntryInfo {
  /** The staged file holding the bytes. */
  path: string;
}

export interface WriteOptions {
  /** Encrypt with this passphrase (Argon2id + AES-256-GCM). Omit for a plain container. */
  passphrase?: string;
  kdf?: Partial<Pick<KdfParams, 'm' | 't' | 'p'>>;
  chunkSize?: number;
}

export type ManifestInput = Omit<Manifest, 'entries' | 'contentHash' | 'version' | 'minReaderVersion' | 'format'> & Partial<Pick<Manifest, 'version' | 'minReaderVersion'>>;

class BodySink {
  private parts: Buffer[] = [];
  private len = 0;
  private counter = 0;
  bytes = 0;
  constructor(
    private fh: fs.promises.FileHandle,
    private header: Buffer,
    private enc: { key: Buffer; noncePrefix: Buffer; chunk: number } | null
  ) {}

  private async raw(b: Buffer): Promise<void> {
    let off = 0;
    while (off < b.length) {
      const { bytesWritten } = await this.fh.write(b, off, b.length - off);
      off += bytesWritten;
    }
    this.bytes += b.length;
  }

  async write(b: Buffer): Promise<void> {
    if (!this.enc) return this.raw(b);
    if (b.length === 0) return;
    this.parts.push(b);
    this.len += b.length;
    while (this.len >= this.enc.chunk) await this.flush(false);
  }

  private async flush(last: boolean): Promise<void> {
    const enc = this.enc!;
    const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    const take = last ? all.length : Math.min(enc.chunk, all.length);
    const plain = all.subarray(0, take);
    const rest = all.subarray(take);
    this.parts = rest.length ? [Buffer.from(rest)] : [];
    this.len = rest.length;
    const { cipher, tag } = sealChunk(enc.key, this.header, enc.noncePrefix, this.counter, last, plain);
    this.counter += 1;
    const frame = Buffer.alloc(5);
    frame[0] = last ? 1 : 0;
    frame.writeUInt32BE(cipher.length, 1);
    await this.raw(frame);
    await this.raw(cipher);
    await this.raw(tag);
  }

  async end(): Promise<void> {
    if (this.enc) await this.flush(true);
  }
}

const recordHead = (type: number, name: string, size: number): Buffer => {
  const nb = Buffer.from(name, 'utf8');
  if (nb.length > MAX_NAME) throw new Error('entry name too long');
  const h = Buffer.alloc(1 + 2 + nb.length + 8);
  h[0] = type;
  h.writeUInt16BE(nb.length, 1);
  nb.copy(h, 3);
  h.writeBigUInt64BE(BigInt(size), 3 + nb.length);
  return h;
};

export interface WrittenBackup { path: string; bytes: number; contentHash: string; manifestSha256: string; encrypted: boolean }

/**
 * Assemble the file from staged entries. The manifest (with every entry's size and SHA-256) is written first; each entry's bytes
 * are streamed from its staged file and re-hashed on the way, so a staged file changed after staging cannot slip in.
 */
export async function writeBackup(outPath: string, manifestIn: ManifestInput, staged: StagedEntry[], opts: WriteOptions = {}): Promise<WrittenBackup> {
  for (const e of staged) checkEntryName(e.name);
  const entries: EntryInfo[] = staged.map(({ name, kind, size, sha256 }) => ({ name, kind, size, sha256 }));
  const manifest: Manifest = {
    ...manifestIn,
    format: 'myshop-full-backup',
    version: manifestIn.version ?? FORMAT_VERSION,
    minReaderVersion: manifestIn.minReaderVersion ?? 1,
    entries,
    contentHash: contentHashOf(entries),
  } as Manifest;
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const manifestSha = sha256Hex(manifestBytes);

  const encrypted = opts.passphrase != null;
  const chunk = opts.chunkSize ?? CHUNK_SIZE;
  const header: Header = { format: 'myshopbackup', v: FORMAT_VERSION, enc: encrypted ? 'aes-256-gcm' : 'none' };
  let keys: Awaited<ReturnType<typeof deriveKeys>> | null = null;
  let noncePrefix = Buffer.alloc(0);
  if (encrypted) {
    header.chunk = chunk;
    noncePrefix = crypto.randomBytes(8);
    header.noncePrefix = noncePrefix.toString('base64');
    header.kdf = newKdfParams(opts.kdf);
    keys = await deriveKeys(opts.passphrase!, header.kdf);
  }
  const headerJson = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(8 + 2 + 4);
  MAGIC.copy(prefix, 0);
  prefix.writeUInt16BE(FORMAT_VERSION, 8);
  prefix.writeUInt32BE(headerJson.length, 10);
  const aadHeader = Buffer.concat([prefix, headerJson]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(headerJson), 0);

  const partial = `${outPath}.partial`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const fh = await fs.promises.open(partial, 'w');
  let total = 0;
  try {
    await fh.write(aadHeader);
    await fh.write(crc);
    total += aadHeader.length + crc.length;
    if (keys) {
      const kc = keyCheck(keys.checkKey, aadHeader);
      await fh.write(kc);
      total += kc.length;
    }
    const sink = new BodySink(fh, aadHeader, keys ? { key: keys.encKey, noncePrefix, chunk } : null);
    await sink.write(recordHead(T_MANIFEST, 'manifest.json', manifestBytes.length));
    await sink.write(manifestBytes);
    for (const e of staged) {
      await sink.write(recordHead(T_ENTRY, e.name, e.size));
      const hash = crypto.createHash('sha256');
      let seen = 0;
      const rs = fs.createReadStream(e.path, { highWaterMark: 1 << 20 });
      for await (const piece of rs) {
        hash.update(piece as Buffer);
        seen += (piece as Buffer).length;
        await sink.write(piece as Buffer);
      }
      if (seen !== e.size || hash.digest('hex') !== e.sha256) throw new Error(`staged entry ${e.name} changed after it was hashed`);
    }
    const endJson = Buffer.from(JSON.stringify({ entries: entries.length, manifestSha256: manifestSha }));
    await sink.write(recordHead(T_END, '', endJson.length));
    await sink.write(endJson);
    await sink.end();
    total += sink.bytes;
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => undefined);
    fs.rmSync(partial, { force: true });
    throw e;
  }
  await fh.close();
  fs.renameSync(partial, outPath);
  return { path: outPath, bytes: total, contentHash: manifest.contentHash, manifestSha256: manifestSha, encrypted };
}

// ---- staging (hash while writing) -------------------------------------------------------------------------------------------------------

export class StagedWriter {
  private hash = crypto.createHash('sha256');
  private size = 0;
  private fh: fs.promises.FileHandle | null = null;
  constructor(private stager: EntryStager, readonly name: string, private kind: EntryKind, private file: string) {}
  async open(): Promise<this> {
    this.fh = await fs.promises.open(this.file, 'w');
    return this;
  }
  async write(data: Buffer | string): Promise<void> {
    const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.hash.update(b);
    this.size += b.length;
    let off = 0;
    while (off < b.length) {
      const { bytesWritten } = await this.fh!.write(b, off, b.length - off);
      off += bytesWritten;
    }
  }
  get bytes(): number { return this.size; }
  async end(): Promise<StagedEntry> {
    await this.fh!.close();
    this.fh = null;
    return this.stager.register({ name: this.name, kind: this.kind, size: this.size, sha256: this.hash.digest('hex'), path: this.file });
  }
  async abort(): Promise<void> {
    await this.fh?.close().catch(() => undefined);
    fs.rmSync(this.file, { force: true });
  }
}

/** A temporary directory of entries, each hashed as it is written; `cleanup()` removes it. */
export class EntryStager {
  readonly entries: StagedEntry[] = [];
  private seq = 0;
  readonly dir: string;
  constructor(dir?: string) {
    this.dir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-stage-'));
    fs.mkdirSync(this.dir, { recursive: true });
  }
  register(e: StagedEntry): StagedEntry {
    checkEntryName(e.name);
    if (this.entries.some((x) => x.name === e.name)) throw new Error(`duplicate entry ${e.name}`);
    this.entries.push(e);
    return e;
  }
  private nextFile(): string { return path.join(this.dir, `${String(++this.seq).padStart(6, '0')}.entry`); }
  async openWriter(name: string, kind: EntryKind): Promise<StagedWriter> {
    checkEntryName(name);
    return new StagedWriter(this, name, kind, this.nextFile()).open();
  }
  async addBuffer(name: string, kind: EntryKind, data: Buffer | string): Promise<StagedEntry> {
    const w = await this.openWriter(name, kind);
    await w.write(data);
    return w.end();
  }
  async addJson(name: string, kind: EntryKind, value: unknown): Promise<StagedEntry> {
    return this.addBuffer(name, kind, JSON.stringify(value));
  }
  /** Copy a file in, hashing as it goes. */
  async addFile(name: string, kind: EntryKind, source: string): Promise<StagedEntry> {
    const w = await this.openWriter(name, kind);
    try {
      for await (const piece of fs.createReadStream(source, { highWaterMark: 1 << 20 })) await w.write(piece as Buffer);
    } catch (e) {
      await w.abort();
      throw e;
    }
    return w.end();
  }
  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

// ---- reading ----------------------------------------------------------------------------------------------------------------------------

interface Prefix { version: number; headerLen: number }

async function readExactAt(fh: fs.promises.FileHandle, pos: number, n: number): Promise<Buffer | null> {
  const b = Buffer.alloc(n);
  let off = 0;
  while (off < n) {
    const { bytesRead } = await fh.read(b, off, n - off, pos + off);
    if (bytesRead === 0) return null;
    off += bytesRead;
  }
  return b;
}

async function parseHead(fh: fs.promises.FileHandle, size: number): Promise<{ prefix: Prefix; header: Header; aadHeader: Buffer; headerJson: Buffer; crcOk: boolean; bodyStart: number; encrypted: boolean }> {
  const p = await readExactAt(fh, 0, 14);
  if (!p || !p.subarray(0, 8).equals(MAGIC)) return fail('NOT_A_BACKUP');
  const version = p.readUInt16BE(8);
  const headerLen = p.readUInt32BE(10);
  if (version > FORMAT_VERSION) return fail('UNSUPPORTED_VERSION', { formatVersion: version });
  if (headerLen === 0 || headerLen > MAX_HEADER || 14 + headerLen + 4 > size) return fail('DAMAGED', { part: 'header' });
  const headerJson = await readExactAt(fh, 14, headerLen);
  const crcBuf = await readExactAt(fh, 14 + headerLen, 4);
  if (!headerJson || !crcBuf) return fail('DAMAGED', { part: 'header' });
  const crcOk = crcBuf.readUInt32BE(0) === crc32(headerJson);
  let header: Header;
  try {
    header = JSON.parse(headerJson.toString('utf8'));
  } catch {
    return fail('DAMAGED', { part: 'header' });
  }
  if (!crcOk) return fail('DAMAGED', { part: 'header' });
  if (header.format !== 'myshopbackup' || header.v !== version) return fail('UNSUPPORTED_VERSION', { formatVersion: header.v });
  if (header.enc !== 'aes-256-gcm' && header.enc !== 'none') return fail('UNSUPPORTED_VERSION', { cipher: String(header.enc) });
  const encrypted = header.enc === 'aes-256-gcm';
  if (encrypted) {
    if (!header.kdf || header.kdf.alg !== 'argon2id') return fail('UNSUPPORTED_VERSION', { kdf: String((header.kdf as any)?.alg) });
    if (!kdfWithinLimits(header.kdf) || !Number.isInteger(header.chunk) || header.chunk! < 4096 || header.chunk! > 16 * 1024 * 1024
      || Buffer.from(header.noncePrefix ?? '', 'base64').length !== 8) return fail('DAMAGED', { part: 'header' });
  }
  return { prefix: { version, headerLen }, header, aadHeader: Buffer.concat([p, headerJson]), headerJson, crcOk, bodyStart: 14 + headerLen + 4 + (encrypted ? KEY_CHECK_LENGTH : 0), encrypted };
}

/** Header-only inspection: needs no passphrase and decrypts nothing. */
export async function inspectHeader(file: string): Promise<HeaderInfo> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const h = await parseHead(fh, size);
    return {
      supported: true, encrypted: h.encrypted, formatVersion: h.prefix.version, sizeBytes: size,
      ...(h.header.kdf ? { kdf: { alg: h.header.kdf.alg, m: h.header.kdf.m, t: h.header.kdf.t, p: h.header.kdf.p } } : {}),
    };
  } catch (e) {
    if (e instanceof BackupError && e.code === 'UNSUPPORTED_VERSION') return { supported: false, encrypted: false, formatVersion: Number(e.detail?.formatVersion ?? 0), sizeBytes: (await fh.stat()).size };
    throw e;
  } finally {
    await fh.close();
  }
}

/** Sequential byte access over an async source of Buffers. */
class ByteReader {
  private cur: Buffer = Buffer.alloc(0);
  private off = 0;
  constructor(private it: AsyncIterator<Buffer>) {}
  private async fill(): Promise<boolean> {
    while (this.off >= this.cur.length) {
      const n = await this.it.next();
      if (n.done) return false;
      this.cur = n.value;
      this.off = 0;
    }
    return true;
  }
  async read(n: number): Promise<Buffer> {
    const out = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      if (!(await this.fill())) return fail('DAMAGED', { part: 'body', why: 'cut short' });
      const take = Math.min(n - got, this.cur.length - this.off);
      this.cur.copy(out, got, this.off, this.off + take);
      this.off += take;
      got += take;
    }
    return out;
  }
  /** Up to `limit` bytes of what is available now (a view into an internal buffer, valid until the next read). */
  async next(limit: number): Promise<Buffer> {
    if (!(await this.fill())) return fail('DAMAGED', { part: 'body', why: 'cut short' });
    const take = Math.min(limit, this.cur.length - this.off);
    const out = this.cur.subarray(this.off, this.off + take);
    this.off += take;
    return out;
  }
  /** True when nothing more follows. */
  async atEnd(): Promise<boolean> { return !(await this.fill()); }
}

export interface EntryStream {
  name: string;
  size: number;
  /** The bytes, in pieces. Consume it fully or call `skip()`; the next entry is only reachable afterwards. */
  chunks(): AsyncGenerator<Buffer>;
  buffer(maxBytes?: number): Promise<Buffer>;
  skip(): Promise<void>;
}

export interface VerifyReport { ok: true; entries: number; bytes: number; contentHash: string; manifestSha256: string }

export class BackupReader {
  private manifestCache: { value: Manifest; sha256: string } | null = null;
  private iterated = false;
  private constructor(
    private fh: fs.promises.FileHandle,
    readonly info: HeaderInfo,
    private body: ByteReader
  ) {}

  static async open(file: string, opts: { passphrase?: string } = {}): Promise<BackupReader> {
    const fh = await fs.promises.open(file, 'r');
    try {
      const size = (await fh.stat()).size;
      const h = await parseHead(fh, size);
      let keys: Awaited<ReturnType<typeof deriveKeys>> | null = null;
      if (h.encrypted) {
        if (opts.passphrase == null || opts.passphrase === '') return fail('PASSPHRASE_REQUIRED');
        const stored = await readExactAt(fh, 14 + h.prefix.headerLen + 4, KEY_CHECK_LENGTH);
        if (!stored) return fail('DAMAGED', { part: 'header' });
        keys = await deriveKeys(opts.passphrase, h.header.kdf!);
        if (!keyCheckMatches(keyCheck(keys.checkKey, h.aadHeader), stored)) return fail('INVALID_PASSPHRASE');
      }
      const chunks = h.encrypted
        ? decryptedChunks(fh, h.bodyStart, size, h.aadHeader, keys!.encKey, Buffer.from(h.header.noncePrefix!, 'base64'))
        : plainChunks(fh, h.bodyStart, size);
      const info: HeaderInfo = {
        supported: true, encrypted: h.encrypted, formatVersion: h.prefix.version, sizeBytes: size,
        ...(h.header.kdf ? { kdf: { alg: h.header.kdf.alg, m: h.header.kdf.m, t: h.header.kdf.t, p: h.header.kdf.p } } : {}),
      };
      return new BackupReader(fh, info, new ByteReader(chunks[Symbol.asyncIterator]()));
    } catch (e) {
      await fh.close().catch(() => undefined);
      throw e;
    }
  }

  private async readRecordHead(): Promise<{ type: number; name: string; size: number }> {
    const t = await this.body.read(3);
    const nameLen = t.readUInt16BE(1);
    if (nameLen > MAX_NAME) return fail('DAMAGED', { part: 'record' });
    const name = (await this.body.read(nameLen)).toString('utf8');
    const sz = (await this.body.read(8)).readBigUInt64BE(0);
    if (sz > BigInt(Number.MAX_SAFE_INTEGER)) return fail('DAMAGED', { part: 'record' });
    return { type: t[0], name, size: Number(sz) };
  }

  async manifest(): Promise<Manifest> {
    if (this.manifestCache) return this.manifestCache.value;
    const h = await this.readRecordHead();
    if (h.type !== T_MANIFEST || h.name !== 'manifest.json' || h.size > MAX_MANIFEST) return fail('DAMAGED', { part: 'manifest' });
    const bytes = await this.body.read(h.size);
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      return fail('DAMAGED', { part: 'manifest' });
    }
    let m: Manifest;
    try {
      m = validateManifest(parsed);
    } catch (e: any) {
      return fail('DAMAGED', { part: 'manifest', why: String(e?.message).slice(0, 120) });
    }
    if (m.minReaderVersion > FORMAT_VERSION) return fail('UNSUPPORTED_VERSION', { minReaderVersion: m.minReaderVersion });
    this.manifestCache = { value: m, sha256: sha256Hex(bytes) };
    return m;
  }

  /** Entries in file order. Each must be consumed or skipped before the next; at the end the end record is checked. */
  async *entries(): AsyncGenerator<EntryStream> {
    if (this.iterated) throw new Error('entries() can be read once');
    this.iterated = true;
    const m = await this.manifest();
    for (let i = 0; i < m.entries.length; i++) {
      const h = await this.readRecordHead();
      const want = m.entries[i];
      if (h.type !== T_ENTRY || h.name !== want.name || h.size !== want.size) return fail('DAMAGED', { part: 'entry', entry: want.name });
      let started = false;
      let remaining = h.size;
      const body = this.body;
      const es: EntryStream = {
        name: h.name,
        size: h.size,
        chunks: async function* () {
          if (started) throw new Error('entry already consumed');
          started = true;
          while (remaining > 0) {
            const piece = await body.next(remaining);
            remaining -= piece.length;
            yield piece;
          }
        },
        async buffer(maxBytes = 256 * 1024 * 1024) {
          if (h.size > maxBytes) throw new Error(`entry ${h.name} is larger than ${maxBytes} bytes`);
          const parts: Buffer[] = [];
          for await (const p of this.chunks()) parts.push(Buffer.from(p));
          return Buffer.concat(parts);
        },
        async skip() {
          started = true;
          while (remaining > 0) remaining -= (await body.next(remaining)).length;
        },
      };
      yield es;
      await es.skip();
    }
    const end = await this.readRecordHead();
    if (end.type !== T_END) return fail('DAMAGED', { part: 'end' });
    let endInfo: any;
    try { endInfo = JSON.parse((await this.body.read(end.size)).toString('utf8')); } catch { return fail('DAMAGED', { part: 'end' }); }
    if (endInfo.entries !== m.entries.length || endInfo.manifestSha256 !== this.manifestCache!.sha256) return fail('DAMAGED', { part: 'end' });
    if (!(await this.body.atEnd())) return fail('DAMAGED', { part: 'end', why: 'trailing data' });
  }

  get manifestSha256(): string | null { return this.manifestCache?.sha256 ?? null; }

  /** Read everything once and check each entry's size and SHA-256, the content hash and the end record. */
  async verify(onEntry?: (name: string, bytes: number) => void): Promise<VerifyReport> {
    const m = await this.manifest();
    let bytes = 0;
    let n = 0;
    const byName = new Map(m.entries.map((e) => [e.name, e]));
    for await (const e of this.entries()) {
      const want = byName.get(e.name);
      if (!want) return fail('DAMAGED', { entry: e.name });
      const h = crypto.createHash('sha256');
      let size = 0;
      for await (const piece of e.chunks()) { h.update(piece); size += piece.length; }
      if (size !== want.size || h.digest('hex') !== want.sha256) return fail('DAMAGED', { entry: e.name, why: 'hash' });
      bytes += size;
      n += 1;
      onEntry?.(e.name, size);
    }
    return { ok: true, entries: n, bytes, contentHash: m.contentHash, manifestSha256: this.manifestCache!.sha256 };
  }

  async close(): Promise<void> {
    await this.fh.close().catch(() => undefined);
  }
}

async function* plainChunks(fh: fs.promises.FileHandle, start: number, size: number): AsyncGenerator<Buffer> {
  let pos = start;
  while (pos < size) {
    const n = Math.min(1 << 20, size - pos);
    const b = await readExactAt(fh, pos, n);
    if (!b) return fail('DAMAGED', { part: 'body' });
    pos += n;
    yield b;
  }
}

async function* decryptedChunks(fh: fs.promises.FileHandle, start: number, size: number, aadHeader: Buffer, key: Buffer, noncePrefix: Buffer): AsyncGenerator<Buffer> {
  let pos = start;
  let counter = 0;
  for (;;) {
    if (pos >= size) return fail('DAMAGED', { part: 'body', why: 'cut short (no final chunk)' });
    const frame = await readExactAt(fh, pos, 5);
    if (!frame) return fail('DAMAGED', { part: 'body' });
    const last = frame[0] === 1;
    if (frame[0] > 1) return fail('DAMAGED', { part: 'body' });
    const len = frame.readUInt32BE(1);
    if (len > 17 * 1024 * 1024 || pos + 5 + len + TAG_LENGTH > size) return fail('DAMAGED', { part: 'body', why: 'cut short' });
    const body = await readExactAt(fh, pos + 5, len + TAG_LENGTH);
    if (!body) return fail('DAMAGED', { part: 'body' });
    const plain = openChunk(key, aadHeader, noncePrefix, counter, last, body.subarray(0, len), body.subarray(len));
    if (!plain) return fail('DAMAGED', { part: 'body', chunk: counter });
    counter += 1;
    pos += 5 + len + TAG_LENGTH;
    if (plain.length) yield plain;
    if (last) {
      if (pos !== size) return fail('DAMAGED', { part: 'body', why: 'trailing data' });
      return;
    }
  }
}

export const openBackup = (file: string, opts: { passphrase?: string } = {}): Promise<BackupReader> => BackupReader.open(file, opts);

/** Open, authenticate and read only the manifest (the Preview's first step). Reads the first chunk(s), not the file. */
export async function readManifest(file: string, passphrase?: string): Promise<Manifest> {
  const r = await openBackup(file, { passphrase });
  try {
    return await r.manifest();
  } finally {
    await r.close();
  }
}

/** Open and verify the whole file. */
export async function verifyBackup(file: string, passphrase?: string): Promise<VerifyReport & { manifest: Manifest }> {
  const r = await openBackup(file, { passphrase });
  try {
    const manifest = await r.manifest();
    const v = await r.verify();
    return { ...v, manifest };
  } finally {
    await r.close();
  }
}
