import { describe, expect, it } from 'vitest';
import { canon, decimalsOf, fmt, fmtWide, mul, parseDec, roundWideTo2, sameDec, sumDec, sumWide } from '../decimal.js';
import { canonDec, canonWide, computeTotals, contentHashOf, inspectImage, reportedUnitCost, type PkgBatch, type PkgSku, type PkgStockLine } from '../packageFormat.js';

describe('exact decimals (no floating point anywhere)', () => {
  it('parses plain decimals exactly, refuses everything else', () => {
    expect(parseDec('12.50')).toBe(12_500_000n);
    expect(parseDec('-0.000001')).toBe(-1n);
    expect(parseDec('7')).toBe(7_000_000n);
    expect(parseDec(7)).toBe(7_000_000n);
    for (const bad of ['', 'abc', '1,5', '1e3', '0.1234567', '.5', '5.', null, undefined, NaN, 1.5, {}, '1 2']) expect(parseDec(bad as any)).toBeNull();
  });

  it('0.1 + 0.2 is exactly 0.3 and large sums do not drift', () => {
    expect(sumDec([parseDec('0.1')!, parseDec('0.2')!])).toBe(parseDec('0.3'));
    const xs = Array.from({ length: 100_000 }, () => parseDec('0.01')!);
    expect(fmt(sumDec(xs), 2)).toBe('1000.00');
    // a float would give 1000.0000000001584 here
    expect(0.01 * 100000).toBeCloseTo(1000, 6);
  });

  it('a product keeps every decimal and is rounded only once, half away from zero', () => {
    const w = mul(parseDec('12.34')!, parseDec('56.78')!); // 700.6652
    expect(fmtWide(w, 4)).toBe('700.6652');
    expect(fmt(roundWideTo2(w), 2)).toBe('700.67');
    expect(fmt(roundWideTo2(mul(parseDec('0.05')!, parseDec('0.10')!)), 2)).toBe('0.01'); // 0.005 -> 0.01
    expect(fmt(roundWideTo2(mul(parseDec('0.049')!, parseDec('0.10')!)), 2)).toBe('0.00');
    expect(sumWide([mul(parseDec('1.01')!, parseDec('1.01')!), mul(parseDec('2.02')!, parseDec('2.02')!)])).toBe(mul(parseDec('1.01')!, parseDec('1.01')!) * 5n);
  });

  it('compares numerically, not as text', () => {
    expect(sameDec('10', '10.00')).toBe(true);
    expect(sameDec('10.0000', 10)).toBe(true);
    expect(sameDec('10.01', '10.010000')).toBe(true);
    expect(sameDec('10.01', '10.02')).toBe(false);
    expect(sameDec('x', 'x')).toBe(false);
    expect(decimalsOf('10.5000')).toBe(1);
    expect(decimalsOf('10')).toBe(0);
    expect(decimalsOf('10.005')).toBe(3);
    expect(canon('12.5000')).toBe('12.5');
    expect(canon('0.000000')).toBe('0');
  });

  it('formats negatives and zero without a stray sign', () => {
    expect(fmt(parseDec('-4')!, 2)).toBe('-4.00');
    expect(fmt(0n, 2)).toBe('0.00');
    expect(canonDec(parseDec('-0.5')!)).toBe('-0.5');
    expect(canonWide(0n)).toBe('0');
  });
});

describe('package helpers', () => {
  it('the reported unit cost follows the system rule COALESCE(NULLIF(average_cost, 0), cost_price, 0)', () => {
    expect(reportedUnitCost('298.00', '310.00')).toBe('298.00');
    expect(reportedUnitCost('0', '310')).toBe('310.00');
    expect(reportedUnitCost(null, '310')).toBe('310.00');
    expect(reportedUnitCost(null, null)).toBe('0.00');
    expect(reportedUnitCost('0.00', '0.00')).toBe('0.00');
  });

  it('recognises real pictures by their bytes, and a cut-off file as damaged', () => {
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 1), Buffer.from([0xff, 0xd9])]);
    expect(inspectImage(jpg)).toEqual({ ext: 'jpg', intact: true });
    expect(inspectImage(jpg.subarray(0, jpg.length - 2))).toEqual({ ext: 'jpg', intact: false });
    expect(inspectImage(Buffer.from('<html>not a picture at all</html>'))).toBeNull();
    expect(inspectImage(Buffer.alloc(4))).toBeNull();
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(6, 2)]);
    webp.writeUInt32LE(webp.length - 8, 4);
    expect(inspectImage(webp)).toEqual({ ext: 'webp', intact: true });
  });

  it('the content hash depends on the files only (not the manifest), and on every file', () => {
    const f = { 'manifest.json': { sha256: 'aa' }, 'data/a.json': { sha256: '11' }, 'data/b.json': { sha256: '22' } };
    expect(contentHashOf(f)).toBe(contentHashOf({ ...f, 'manifest.json': { sha256: 'zz' } }));
    expect(contentHashOf(f)).not.toBe(contentHashOf({ ...f, 'data/b.json': { sha256: '23' } }));
    expect(contentHashOf(f)).toBe(contentHashOf({ 'data/b.json': f['data/b.json'], 'data/a.json': f['data/a.json'] }));
  });

  it('totals: reported value counts active SKUs only, the all-items value counts every SKU, batch layers are separate', () => {
    const sku = (s: string, active: boolean) => ({ sku: s, active } as PkgSku);
    const line = (s: string, q: string, c: string): PkgStockLine => ({ sku: s, warehouse: 'MAIN', onHand: q, unitCost: c, reserved: '1.00', layers: 'batches' });
    const batch = (s: string, q: string, c: string, synthetic = false): PkgBatch => ({ sku: s, warehouse: 'MAIN', batchNo: 'b', expiry: null, received: q, remaining: q, cost: c, createdAt: null, synthetic });
    const t = computeTotals({
      skus: [sku('A', true), sku('B', false)],
      stock: [line('A', '3.00', '10.10'), line('B', '2.00', '5.05')],
      batches: [batch('A', '1.0000', '12.00'), batch('A', '2.0000', '9.05'), batch('B', '2.00', '5.05', true)],
      images: [],
    });
    expect(t).toMatchObject({
      skuCount: 2, skuActiveCount: 1, skusWithStock: 2, totalQuantity: '5', reportedValue: '30.3', allItemsValue: '40.4',
      batchCount: 3, batchQuantity: '5', batchLayerValue: '40.2', realBatchLayerValue: '30.1', syntheticBatchLayerValue: '10.1', syntheticBatchCount: 1, reservedNotMigrated: '2',
    });
  });
});
