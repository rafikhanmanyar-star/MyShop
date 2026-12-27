/**
 * 1.2.14 receipt printer regression: the document a silent print is made from, and proof that the document of the Windows dialog / preview
 * path is still EXACTLY the one v1.1.33 printed on the shop's printer.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/edition', () => ({ IS_STANDALONE: true, hasFeature: () => false }));
vi.mock('./barcodeUtil', () => ({ generateBarcodeBase64: () => '' }));

import { generateReceiptHTML } from './receiptBuilder';

const sale = { storeName: 'Karim General Store', items: [{ name: 'Tea', quantity: 1, unitPrice: 100, total: 100 }], subtotal: 100, discount: 0, tax: 0, total: 100, payments: [{ method: 'Cash', amount: 100 }] } as any;
const style = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html.replace(/<style>@font-face[\s\S]*?<\/style>/, ''))![1];

describe('silent receipt document (desktop app, no dialog)', () => {
  it.each([['80mm', 80], ['58mm', 58]] as const)('%s: declares its paper, is exactly that wide, and is only as tall as its content', (w, mm) => {
    const html = generateReceiptHTML(sale, { receipt_width: w } as any, { target: 'silent' });
    const css = style(html);
    expect(html).toContain(`<meta name="myshop-paper-width-mm" content="${mm}">`);
    // no extra blank page / feed from the layout: nothing ties the height to the window or the page
    expect(css).not.toMatch(/100vh|100dvh|vh\b/);
    expect(css).toMatch(/min-height:\s*0;\s*height:\s*auto/);
    // no invalid '@page size: 80mm auto' (Chromium ignores the whole rule and falls back to Letter); the app sends the page size
    expect(css).not.toMatch(/@page\s*\{[^}]*size\s*:/);
    expect(css).toMatch(/@page\s*\{\s*margin:\s*0;\s*\}/);
    // exactly the paper width (the printed text wraps where the page does)
    expect(css).toContain(`width: ${mm}mm; max-width: ${mm}mm;`);
    expect(css).toMatch(new RegExp(`body \\{ font-family:[^}]*width: ${mm}mm; max-width: ${mm}mm;`));
  });

  it('the margins the shop set are applied as padding (identically on screen and on paper), not as @page margins or a screen/print switch', () => {
    const css = style(generateReceiptHTML(sale, { receipt_width: '80mm', margin_top_mm: 3, margin_right_mm: 5, margin_bottom_mm: 4, margin_left_mm: 2 } as any, { target: 'silent' }));
    expect(css).toContain('body { padding: 3mm 5mm 4mm 2mm; }');
    expect(css).not.toMatch(/@media\s+(screen|print)/);
  });

  it('the receipt content is the same in both targets (only the page geometry differs)', () => {
    const body = (h: string) => h.slice(h.indexOf('<body>'));
    expect(body(generateReceiptHTML(sale, { receipt_width: '80mm' } as any, { target: 'silent' }))).toBe(body(generateReceiptHTML(sale, { receipt_width: '80mm' } as any)));
  });
});

describe('Windows-dialog / preview document: unchanged from v1.1.33 (the known-good setup)', () => {
  it('default target = the old page rules, byte for byte', () => {
    const css = style(generateReceiptHTML(sale, { receipt_width: '80mm' } as any));
    expect(css).toContain('@page { size: 80mm auto; margin: 2mm 4mm 2mm 2mm; }');
    expect(css).toContain('html, body { min-height: 100vh; overflow: visible; display: block; margin: 0; width: 100%; box-sizing: border-box; }');
    expect(css).toContain('@media screen {\n  body { padding: 2mm 4mm 2mm 2mm; }\n}');
    expect(css).toContain('@media print {\n  body { padding: 0 !important; }\n}');
    expect(generateReceiptHTML(sale, { receipt_width: '80mm' } as any)).not.toContain('myshop-paper-width-mm');
    expect(generateReceiptHTML(sale, { receipt_width: '58mm' } as any)).toContain('@page { size: 58mm auto;');
  });
  it('an explicit dialog target is the same document as the default', () => {
    expect(generateReceiptHTML(sale, { receipt_width: '80mm' } as any, { target: 'dialog' })).toBe(generateReceiptHTML(sale, { receipt_width: '80mm' } as any));
  });
});
