import { describe, expect, it } from 'vitest';
import { fefoOrder, normalizeBatches } from '../batchNormalize.js';
import { canonDec, canonWide, inspectImage, type PkgBatch } from '../packageFormat.js';
import { pictureRefPath } from '../migrationExport.js';
import { parseDec } from '../decimal.js';

const D = (s: string) => parseDec(s)!;
const b = (no: string, rem: string, cost: string, expiry: string | null, createdAt: string | null = null): PkgBatch => ({
  sku: 'S', warehouse: 'MAIN', batchNo: no, expiry, received: rem, remaining: rem, cost, createdAt, synthetic: false,
});
const who = { sku: 'S', warehouse: 'MAIN' };

describe('stale batches are rebuilt to the stock count (the stock count is authoritative)', () => {
  it('excess is taken off in the order the application sells: earliest expiry first, no expiry last', () => {
    const batches = [b('LATE', '10.0000', '3.00', '2099-06-30'), b('SOON', '5.0000', '2.00', '2099-01-31'), b('NONE', '7.0000', '1.00', null)];
    expect(fefoOrder(batches)).toEqual([1, 0, 2]);
    const { batches: out, norm } = normalizeBatches(D('12'), D('2'), batches, 1, who);
    expect(out.map((x) => [x.batchNo, x.remaining])).toEqual([['LATE', '5.0000'], ['NONE', '7.0000']]); // SOON used up, LATE reduced by 5, NONE untouched
    expect(norm).toMatchObject({ kind: 'trim', batchesAffected: 2 });
    expect(canonDec(norm!.originalQty)).toBe('22');
    expect(canonDec(norm!.difference)).toBe('10');
    expect(canonDec(norm!.normalizedQty)).toBe('12');
    expect(norm!.affected).toEqual([{ batchNo: 'SOON', before: '5', after: '0' }, { batchNo: 'LATE', before: '10', after: '5' }]);
    // values are exact: 10x3 + 5x2 + 7x1 = 47 before, 5x3 + 7x1 = 22 after
    expect(canonWide(norm!.originalValue)).toBe('47');
    expect(canonWide(norm!.normalizedValue)).toBe('22');
  });

  it('equal expiry: the earlier created batch first; then the position in the package (deterministic)', () => {
    const batches = [b('B', '4.0000', '1.00', '2099-01-01', '2026-02-01T00:00:00.000000'), b('A', '4.0000', '1.00', '2099-01-01', '2026-01-01T00:00:00.000000'), b('C', '4.0000', '1.00', '2099-01-01', '2026-01-01T00:00:00.000000')];
    expect(fefoOrder(batches)).toEqual([1, 2, 0]);
    const { batches: out } = normalizeBatches(D('6'), D('1'), batches, 1, who);
    expect(out.map((x) => [x.batchNo, x.remaining])).toEqual([['B', '4.0000'], ['C', '2.0000']]);
  });

  it('stock 0: no positive stale batch quantity survives; negative stock: the position is kept elsewhere and no negative batch is invented', () => {
    const batches = [b('X', '4.0000', '5.00', '2099-01-01'), b('Y', '3.0000', '5.00', null)];
    const zero = normalizeBatches(D('0'), D('5'), batches, 1, who);
    expect(zero.batches).toEqual([]);
    expect(zero.norm).toMatchObject({ kind: 'zero', batchesAffected: 2 });
    const neg = normalizeBatches(D('-3'), D('5'), batches, 1, who);
    expect(neg.batches).toEqual([]);
    expect(neg.norm).toMatchObject({ kind: 'negative' });
    expect(canonDec(neg.norm!.stock)).toBe('-3'); // the stock count itself is never touched
    expect(normalizeBatches(D('-3'), D('5'), [], 1, who).norm).toBeNull();
    expect(normalizeBatches(D('0'), D('5'), [], 1, who).norm).toBeNull();
  });

  it('a shortfall gets ONE clearly identified migration batch for the difference only, at the line cost basis', () => {
    const { batches: out, norm } = normalizeBatches(D('5'), D('12.5'), [b('R', '3.0000', '9.00', '2099-01-01')], 7, who);
    expect(out).toHaveLength(2);
    expect(out[0].remaining).toBe('3.0000');
    expect(out[1]).toMatchObject({ batchNo: 'MIG-NORM-7', remaining: '2', received: '2', cost: '12.5', synthetic: true, expiry: null, sku: 'S', warehouse: 'MAIN' });
    expect(norm).toMatchObject({ kind: 'shortfall', batchesAffected: 1 });
    expect(canonDec(norm!.difference)).toBe('-2');
  });

  it('batches that already match are left exactly as they are (same objects)', () => {
    const batches = [b('A', '2.5000', '4.00', null), b('B', '2.5000', '4.00', null)];
    const r = normalizeBatches(D('5'), D('4'), batches, 1, who);
    expect(r.norm).toBeNull();
    expect(r.batches).toBe(batches);
  });

  it('INVARIANT over many cases: after the rebuild the batches add up to max(stock, 0) exactly, the stock never moves, a batch never grows or goes negative', () => {
    let seed = 12345;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 2000; i++) {
      const n = rnd(6);
      const batches = Array.from({ length: n }, (_, k) => b(`B${k}`, `${1 + rnd(40)}.${String(rnd(100)).padStart(2, '0')}00`, `${rnd(90)}.${String(rnd(100)).padStart(2, '0')}`, rnd(3) === 0 ? null : `20${50 + rnd(40)}-0${1 + rnd(9)}-1${rnd(10)}`, rnd(2) ? `2026-0${1 + rnd(9)}-01T00:00:00.000000` : null));
      const stock = D(`${rnd(120) - 20}.${String(rnd(100)).padStart(2, '0')}`);
      const cost = D(`${rnd(50)}.${String(rnd(100)).padStart(2, '0')}`);
      const { batches: out, norm } = normalizeBatches(stock, cost, batches, i, who);
      const sum = out.reduce((a, x) => a + D(x.remaining), 0n);
      expect(sum).toBe(stock > 0n ? stock : 0n);
      for (const x of out) expect(D(x.remaining) > 0n).toBe(true);
      for (const x of out.filter((y) => !y.synthetic)) expect(D(x.remaining) <= D(batches.find((o) => o.batchNo === x.batchNo)!.remaining)).toBe(true);
      if (norm) expect(norm.stock).toBe(stock);
    }
  });
});

describe('pictures: AVIF and absolute web addresses', () => {
  const box = (type: string, payload: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + payload.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, payload]); };
  const avif = () => Buffer.concat([
    box('ftyp', Buffer.concat([Buffer.from('avif'), Buffer.alloc(4), Buffer.from('avifmif1')])),
    box('meta', Buffer.alloc(20, 1)), box('mdat', Buffer.alloc(50, 2)),
  ]);

  it('AVIF is recognised by its signature (not the file name) and a cut-off file is damaged', () => {
    expect(inspectImage(avif())).toEqual({ ext: 'avif', intact: true });
    const cut = avif().subarray(0, avif().length - 10);
    expect(inspectImage(cut)).toEqual({ ext: 'avif', intact: false });
    const heic = Buffer.concat([box('ftyp', Buffer.concat([Buffer.from('heic'), Buffer.alloc(4), Buffer.from('mif1')])), box('mdat', Buffer.alloc(40))]);
    expect(inspectImage(heic)).toBeNull(); // HEIC is not AVIF
    expect(inspectImage(Buffer.from('<html><body>not an image</body></html>'))).toBeNull();
  });

  it('an absolute address of this shop\'s own pictures resolves to its /uploads/product path; any other address is refused and never retained', () => {
    expect(pictureRefPath('/uploads/product/a.jpg')).toEqual({ path: '/uploads/product/a.jpg' });
    expect(pictureRefPath('https://myshop-api-9pd4.onrender.com/uploads/product/a%20b.jpg')).toEqual({ path: '/uploads/product/a%20b.jpg' });
    expect(pictureRefPath('http://localhost:3001/uploads/product/x.png?v=2')).toEqual({ path: '/uploads/product/x.png' });
    expect(pictureRefPath('https://cdn.example.com/photos/x.jpg')).toMatchObject({ reason: expect.stringContaining('not one of this shop') });
    expect(pictureRefPath('https://example.com/uploads/category/x.jpg')).toHaveProperty('reason');
    expect(pictureRefPath('https://')).toHaveProperty('reason');
  });
});
