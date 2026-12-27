import { describe, expect, it, vi } from 'vitest';
import { InputError, isDatabaseError, readCoordinate, sendPlainError } from './plainErrors.js';

const res = () => { const r: any = { s: 0, b: null }; r.status = (n: number) => { r.s = n; return r; }; r.json = (b: any) => { r.b = b; return r; }; return r; };

describe('uat.29 R-4 / R-5: coordinates and plain errors', () => {
  it('reads coordinates and refuses anything out of range before a write', () => {
    expect(readCoordinate(undefined, 'lat')).toBeUndefined();
    expect(readCoordinate(null, 'lat')).toBeNull();
    expect(readCoordinate('', 'lng')).toBeNull();
    expect(readCoordinate('24.8607', 'lat')).toBe(24.8607);
    expect(readCoordinate(-180, 'lng')).toBe(-180);
    expect(() => readCoordinate('1234.5', 'lat')).toThrow('Latitude must be a number between -90 and 90. Nothing was saved.');
    expect(() => readCoordinate(181, 'lng')).toThrow('Longitude must be a number between -180 and 180. Nothing was saved.');
    expect(() => readCoordinate('abc', 'lat')).toThrow(InputError);
    expect(() => readCoordinate({}, 'lat')).toThrow(InputError);
  });

  it('answers a database error in plain words and logs the details', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = Object.assign(new Error('numeric field overflow'), { code: '22003', severity: 'ERROR', routine: 'apply_typmod' });
    expect(isDatabaseError(db)).toBe(true);
    const r = res();
    sendPlainError(r, db, 'test');
    expect(r.s).toBe(500);
    expect(r.b.error).not.toMatch(/numeric|overflow|22003/);
    expect(r.b.error).toMatch(/nothing was changed/);
    expect(String(log.mock.calls[0])).toMatch(/numeric field overflow/);
    log.mockRestore();
  });

  it('keeps plain refusals as they are', () => {
    const a = res(); sendPlainError(a, new InputError('Latitude must be a number between -90 and 90. Nothing was saved.'), 't');
    expect(a).toMatchObject({ s: 400, b: { error: 'Latitude must be a number between -90 and 90. Nothing was saved.' } });
    const b = res(); sendPlainError(b, new Error('This shop URL is already taken by another store. Please choose another.'), 't', 400);
    expect(b).toMatchObject({ s: 400, b: { error: 'This shop URL is already taken by another store. Please choose another.' } });
  });
});

describe('review H-5: database words never reach the screen', async () => {
  const { keepDatabaseTextOffScreen, plainDatabaseText } = await import('./plainErrors.js');
  const answer = (status: number, body: any) => {
    const r: any = { statusCode: status, sent: null };
    r.status = (n: number) => { r.statusCode = n; return r; };
    r.json = (b: any) => { r.sent = b; return r; };
    keepDatabaseTextOffScreen({ method: 'POST', originalUrl: '/api/shop/branches' }, r, () => undefined);
    r.json(body);
    return r;
  };
  it('replaces the database text, logs it, and keeps a plain message as written', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dup = answer(500, { error: 'duplicate key value violates unique constraint "shop_branches_tenant_id_code_key"' });
    expect(dup.statusCode).toBe(500); // review H-7: the route's own status is kept
    expect(dup.sent.error).toMatch(/^This name or code is already used by another record/);
    expect(dup.sent.error).not.toMatch(/constraint|shop_branches/);
    expect(String(log.mock.calls[0])).toMatch(/shop_branches_tenant_id_code_key/);
    const overflow = answer(400, { error: 'numeric field overflow' });
    expect(overflow).toMatchObject({ statusCode: 400, sent: { error: expect.stringMatching(/not in the right form/) } });
    const plain = answer(400, { error: 'This shop URL is already taken by another store. Please choose another.' });
    expect(plain.sent.error).toBe('This shop URL is already taken by another store. Please choose another.');
    const ok = answer(200, { error: 'duplicate key value violates unique constraint "x"' }); // success bodies untouched
    expect(ok.sent.error).toMatch(/duplicate key/);
    expect(plainDatabaseText('relation "shop_x" does not exist')?.text).toMatch(/could not complete this/);
    expect(plainDatabaseText('permission denied for table shop_sales')?.text).toMatch(/could not complete this/);
    expect(plainDatabaseText('Connection terminated unexpectedly')?.text).toMatch(/could not reach its database/);
    const savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5434/shop';
    try {
      expect(plainDatabaseText('connect ECONNREFUSED 127.0.0.1:5434')?.text).toMatch(/could not reach its database/);
      // review H-10: another service's refused or reset connection keeps its own message
      expect(plainDatabaseText('connect ECONNREFUSED 203.0.113.5:443')).toBeNull();
      expect(plainDatabaseText('read ECONNRESET')).toBeNull();
      expect(plainDatabaseText('SMS provider connection timeout')).toBeNull();
    } finally { process.env.DATABASE_URL = savedUrl; }
    const busy = answer(500, { error: 'deadlock detected' });
    expect(busy.statusCode).toBe(500); // never turned into 503, which clients read as "server unreachable"
    log.mockRestore();
  });
});
