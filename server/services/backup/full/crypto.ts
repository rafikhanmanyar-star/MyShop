/**
 * Authenticated encryption of a `.myshopbackup` (decision D13). Standard primitives only:
 *   - Argon2id (RFC 9106, Node's native `crypto.argon2`) turns the passphrase and a random 16-byte salt into 32 bytes;
 *   - HKDF-SHA256 (RFC 5869) derives two independent keys from them: one for the cipher, one for the key check;
 *   - AES-256-GCM encrypts the body in chunks (a single GCM message must not cover a whole backup); the nonce is a random
 *     64-bit per-file prefix followed by a 32-bit chunk counter, and a "last chunk" flag is part of the associated data, so
 *     truncating, reordering or splicing chunks fails authentication;
 *   - the whole plain header is associated data of every chunk;
 *   - the key check is HMAC-SHA256(checkKey, "MYSB-KEYCHECK" ‖ header): it tells a wrong passphrase from a damaged file without
 *     decrypting anything.
 * The passphrase is never stored in the backup. There is no escrow: a forgotten passphrase cannot be recovered.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

export const CHUNK_SIZE = 1 << 20; // 1 MiB of plaintext per chunk
export const TAG_LENGTH = 16;
export const KEY_CHECK_LENGTH = 32;

export interface KdfParams {
  alg: 'argon2id';
  /** memory in KiB */
  m: number;
  /** passes */
  t: number;
  /** lanes */
  p: number;
  /** base64, 16 bytes */
  salt: string;
}

/** Defaults for new backups; the floor is enforced on write and the ceiling on read (a hostile file must not cost the PC gigabytes). */
export const KDF_DEFAULT = { m: 128 * 1024, t: 3, p: 1 } as const;
export const KDF_FLOOR = { m: 64 * 1024, t: 2, p: 1 } as const;
export const KDF_CEILING = { m: 1024 * 1024, t: 10, p: 8 } as const;

// Node >= 24.7 has Argon2id built in (the bundled runtime is 24.21); no dependency is needed.
const argon2Async = promisify((crypto as any).argon2 as (alg: string, params: object, cb: (err: Error | null, key: Buffer) => void) => void) as (alg: string, params: object) => Promise<Buffer>;

export interface Keys { encKey: Buffer; checkKey: Buffer }

/** NFKC so the same passphrase typed on another keyboard layout/OS normalises identically. */
export const normalisePassphrase = (p: string): Buffer => Buffer.from(p.normalize('NFKC'), 'utf8');

export async function deriveKeys(passphrase: string, kdf: KdfParams, extra: { secret?: Buffer; associatedData?: Buffer } = {}): Promise<Keys> {
  const out = await argon2Async('argon2id', {
    message: normalisePassphrase(passphrase),
    nonce: Buffer.from(kdf.salt, 'base64'),
    parallelism: kdf.p,
    tagLength: 32,
    memory: kdf.m,
    passes: kdf.t,
    ...(extra.secret ? { secret: extra.secret } : {}),
    ...(extra.associatedData ? { associatedData: extra.associatedData } : {}),
  });
  const salt = Buffer.from(kdf.salt, 'base64');
  const sub = (info: string) => Buffer.from(crypto.hkdfSync('sha256', out, salt, info, 32));
  return { encKey: sub('MYSB-ENC-v1'), checkKey: sub('MYSB-CHECK-v1') };
}

export function newKdfParams(overrides: Partial<Pick<KdfParams, 'm' | 't' | 'p'>> = {}): KdfParams {
  const m = overrides.m ?? KDF_DEFAULT.m;
  const t = overrides.t ?? KDF_DEFAULT.t;
  const p = overrides.p ?? KDF_DEFAULT.p;
  if (m < KDF_FLOOR.m || t < KDF_FLOOR.t || p < KDF_FLOOR.p) throw new Error(`key derivation parameters below the minimum (memory ${KDF_FLOOR.m} KiB, passes ${KDF_FLOOR.t})`);
  if (m > KDF_CEILING.m || t > KDF_CEILING.t || p > KDF_CEILING.p) throw new Error('key derivation parameters above the maximum');
  return { alg: 'argon2id', m, t, p, salt: crypto.randomBytes(16).toString('base64') };
}

export const kdfWithinLimits = (k: KdfParams): boolean =>
  k.alg === 'argon2id' && Number.isInteger(k.m) && Number.isInteger(k.t) && Number.isInteger(k.p)
  && k.m >= 8 * k.p && k.m <= KDF_CEILING.m && k.t >= 1 && k.t <= KDF_CEILING.t && k.p >= 1 && k.p <= KDF_CEILING.p
  && Buffer.from(k.salt ?? '', 'base64').length === 16;

export function keyCheck(checkKey: Buffer, header: Buffer): Buffer {
  return crypto.createHmac('sha256', checkKey).update('MYSB-KEYCHECK').update(header).digest();
}

export const keyCheckMatches = (a: Buffer, b: Buffer): boolean => a.length === b.length && crypto.timingSafeEqual(a, b);

/** 12-byte GCM nonce: 8-byte random per-file prefix ‖ 32-bit big-endian chunk counter. Unique per key as long as the counter never repeats. */
export function chunkNonce(prefix: Buffer, counter: number): Buffer {
  if (prefix.length !== 8) throw new Error('nonce prefix must be 8 bytes');
  if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) throw new Error('chunk counter out of range');
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(counter, 8);
  return n;
}

const aad = (header: Buffer, last: boolean) => Buffer.concat([header, Buffer.from([last ? 1 : 0])]);

export function sealChunk(encKey: Buffer, header: Buffer, noncePrefix: Buffer, counter: number, last: boolean, plain: Buffer): { cipher: Buffer; tag: Buffer } {
  const c = crypto.createCipheriv('aes-256-gcm', encKey, chunkNonce(noncePrefix, counter), { authTagLength: TAG_LENGTH });
  c.setAAD(aad(header, last));
  const cipher = Buffer.concat([c.update(plain), c.final()]);
  return { cipher, tag: c.getAuthTag() };
}

/** Returns null when the chunk does not authenticate (the caller reports DAMAGED). */
export function openChunk(encKey: Buffer, header: Buffer, noncePrefix: Buffer, counter: number, last: boolean, cipher: Buffer, tag: Buffer): Buffer | null {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey, chunkNonce(noncePrefix, counter), { authTagLength: TAG_LENGTH });
    d.setAAD(aad(header, last));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(cipher), d.final()]);
  } catch {
    return null;
  }
}

/** CRC-32 of the plain header: detects accidental damage so it is not mistaken for a wrong passphrase. */
export function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

// ---- passphrase policy ----------------------------------------------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O, U: nothing to confuse when it is written down

/** 25 random characters in five groups: 125 bits, easy to read aloud and to type. */
export function generatePassphrase(): string {
  const bytes = crypto.randomBytes(25);
  const groups: string[] = [];
  for (let g = 0; g < 5; g++) {
    let s = '';
    for (let i = 0; i < 5; i++) s += CROCKFORD[bytes[g * 5 + i] % 32];
    groups.push(s);
  }
  return groups.join('-');
}

export interface PassphraseCheck { ok: boolean; reason?: string }

/** At least 12 characters, not one repeated character, not a short pattern. A generated passphrase always passes. */
export function checkPassphrase(p: string): PassphraseCheck {
  const s = (p ?? '').normalize('NFKC');
  if ([...s].length < 12) return { ok: false, reason: 'Use at least 12 characters (a generated passphrase is recommended).' };
  if (new Set([...s.toLowerCase()]).size < 5) return { ok: false, reason: 'The passphrase repeats too few different characters.' };
  if (/^(.{1,4})\1{2,}$/.test(s)) return { ok: false, reason: 'The passphrase is a short pattern repeated.' };
  return { ok: true };
}
