/**
 * E8 / D18: a Simple or Network receipt makes no request to the internet (no Google Fonts); it embeds the bundled
 * monospace font. Cloud receipts are unchanged.
 */
import { describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ standalone: true }));
vi.mock('../../config/edition', () => ({ get IS_STANDALONE() { return ed.standalone; }, hasFeature: () => false }));
vi.mock('./barcodeUtil', () => ({ generateBarcodeBase64: () => '' }));

const sale = { storeName: 'Karim General Store', items: [{ name: 'Tea', quantity: 1, unitPrice: 100, total: 100 }], subtotal: 100, discount: 0, tax: 0, total: 100, payments: [{ method: 'Cash', amount: 100 }] } as any;

describe('receipt fonts by edition', () => {
  it.each(['roboto_mono', 'roboto', 'inter'])('offline (%s): no external font URL; the bundled font is embedded', async (font) => {
    ed.standalone = true;
    vi.resetModules();
    const { generateReceiptHTML } = await import('./receiptBuilder');
    const html = generateReceiptHTML(sale, { print_font_family: font } as any);
    expect(html).not.toMatch(/fonts\.googleapis|fonts\.gstatic|https?:\/\//);
    expect(html).toContain("@font-face{font-family:'MyShop Receipt Mono'");
    expect(html).toMatch(/font-family: '[^']+', 'MyShop Receipt Mono'/);
  });

  it('offline, "Courier New" chosen: nothing embedded, nothing fetched', async () => {
    ed.standalone = true;
    vi.resetModules();
    const { generateReceiptHTML } = await import('./receiptBuilder');
    const html = generateReceiptHTML(sale, { print_font_family: 'courier_new' } as any);
    expect(html).not.toMatch(/https?:\/\/|MyShop Receipt Mono/);
  });

  it('cloud: unchanged (web font link as before)', async () => {
    ed.standalone = false;
    vi.resetModules();
    const { generateReceiptHTML } = await import('./receiptBuilder');
    expect(generateReceiptHTML(sale, { print_font_family: 'roboto_mono' } as any)).toMatch(/fonts\.googleapis\.com\/css2\?family=Roboto\+Mono/);
  });
});
