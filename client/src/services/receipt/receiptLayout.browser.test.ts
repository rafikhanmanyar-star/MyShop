// @vitest-environment node
/**
 * 1.2.14 receipt printer regression, proven in a REAL Chromium (headless Edge, no printer): the printed length of a receipt must be the length of
 * its content, whatever the size of the window it is laid out in. Physical 1.2.13: the document was `min-height:100vh`, so a one-line receipt
 * came out as long as the hidden print window (143 mm) and the printer fed ~2 cm (or more) of blank paper.
 *
 * Skips (loudly) when no Edge/Chrome is installed; the pure tests in electron/runtime/printJob.test.js and receiptDocument.test.ts always run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../config/edition', () => ({ IS_STANDALONE: true, hasFeature: () => false }));
vi.mock('./barcodeUtil', () => ({ generateBarcodeBase64: () => '' }));

const edge = [
  process.env.MYSHOP_EDGE ?? '',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => p && fs.existsSync(p));
if (!edge) console.warn('\n!!! RECEIPT LAYOUT TEST SKIPPED: no Edge/Chrome found (set MYSHOP_EDGE)\n');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PX_PER_MM = 96 / 25.4;

class CDP {
  private id = 0; private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>(); private ws: WebSocket; ready: Promise<void>;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ready = new Promise((r, j) => { this.ws.onopen = () => r(); this.ws.onerror = () => j(new Error('cdp socket')); });
    this.ws.onmessage = (m: MessageEvent) => { const d = JSON.parse(String(m.data)); const p = d.id && this.pending.get(d.id); if (p) { this.pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); } };
  }
  send(method: string, params: Record<string, unknown> = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise<any>((res, rej) => this.pending.set(id, { res, rej })); }
  close() { try { this.ws.close(); } catch { /* closing */ } }
}
const listTargets = (port: number) => new Promise<any[]>((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject); });

const sale = (n: number) => ({
  storeName: 'Karim General Store', storeAddress: 'Shop 12, Market Road, Islamabad', storePhone: '0300-0000000', receiptNumber: 'SALE-000123', date: '2026-10-17', time: '14:05',
  cashierName: 'Ub', customerName: n > 3 ? 'Customer A' : undefined,
  items: Array.from({ length: n }, (_, i) => ({ name: `Item number ${i + 1} long product name`, quantity: 1 + (i % 3), unitPrice: 100 + i, total: (1 + (i % 3)) * (100 + i) })),
  subtotal: 1000, discount: 0, tax: 0, total: 1000, payments: [{ method: 'Cash', amount: 1000 }], change: 0,
}) as any;

// bottom of the body box (what the app measures) and of the lowest element inside it
const MEASURE = `(async () => { try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]); } catch (e) {}
  const b = document.body, r = b.getBoundingClientRect(), cs = getComputedStyle(b);
  const last = Math.max(...[...b.querySelectorAll('*')].map((e) => e.getBoundingClientRect().bottom));
  return { bodyBottom: Math.ceil(r.bottom + window.scrollY + (parseFloat(cs.marginBottom) || 0)), lastContentBottom: last, padBottom: parseFloat(cs.paddingBottom) || 0, bodyWidth: r.width, atPage: !!document.querySelector('style') && /@page\\s*\\{[^}]*size\\s*:/i.test(document.querySelector('style').textContent) }; })()`;

describe.skipIf(!edge)('receipt layout in a real browser (silent target)', () => {
  let proc: ChildProcess; let cdp: CDP; let profile: string; let dir: string;
  const evalJs = async (expr: string) => (await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-receipt-layout-'));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-receipt-edge-'));
    const activePort = path.join(profile, 'DevToolsActivePort');
    proc = spawn(edge!, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--disable-background-networking', '--disable-sync', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
    let target: any = null;
    for (let i = 0; i < 40 && !target; i++) { await sleep(500); try {
      if (!fs.existsSync(activePort)) continue;
      const port = Number(fs.readFileSync(activePort, 'utf8').split('\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      target = (await listTargets(port)).find((t) => t.type === 'page'); } catch { /* starting */ } }
    if (!target) throw new Error('browser did not start');
    cdp = new CDP(target.webSocketDebuggerUrl); await cdp.ready;
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  }, 60_000);

  afterAll(async () => {
    try { cdp?.close(); proc?.kill(); } catch { /* gone */ }
    await sleep(500);
    for (const d of [dir, profile]) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp */ }
  });

  const cases: [string, number, '80mm' | '58mm'][] = [['short (1 item)', 1, '80mm'], ['normal (8 items)', 8, '80mm'], ['long (40 items)', 40, '80mm'], ['short on 58 mm paper', 1, '58mm'], ['normal on 58 mm paper', 8, '58mm']];

  it.each(cases)('%s: as long as its content in ANY window; one page at the page size the app sends; no blank block', async (_name, n, width) => {
    const { generateReceiptHTML } = await import('./receiptBuilder');
    const file = path.join(dir, `r-${n}-${width}.html`);
    // RECEIPT_TARGET=dialog runs the same assertions on the 1.2.13 document: the negative control that proves this test detects the defect
    const html = generateReceiptHTML(sale(n), { receipt_width: width } as any, { target: (process.env.RECEIPT_TARGET as 'silent' | 'dialog' | undefined) ?? 'silent' });
    fs.writeFileSync(file, html);
    const widthMm = width === '58mm' ? 58 : 80;
    const widthPx = Math.ceil(widthMm * PX_PER_MM);

    const heights: number[] = [];
    let last: any = null;
    for (const windowHeight of [500, 900, 1500]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: widthPx, height: windowHeight, deviceScaleFactor: 1, mobile: false });
      await cdp.send('Page.navigate', { url: 'file:///' + file.replace(/\\/g, '/') });
      await sleep(900);
      last = await evalJs(MEASURE);
      heights.push(last.bodyBottom);
    }
    // 1. the printed length does not depend on the window (the 1.2.13 defect: 132 / 159 / 238 mm for the same one-item receipt)
    expect(new Set(heights).size, `heights by window height 500/900/1500: ${heights.join('/')}`).toBe(1);
    // 2. nothing blank is added below the content: only the bottom margin the shop set (default 2 mm) separates the last line from the page end
    expect(last.bodyBottom - last.padBottom - last.lastContentBottom).toBeLessThanOrEqual(2);
    // 3. the document is exactly as wide as the paper, and declares no (invalid) @page size
    expect(Math.abs(last.bodyWidth - widthMm * PX_PER_MM)).toBeLessThanOrEqual(1.5);
    expect(last.atPage).toBe(false);
    // 4. at the page the app sends (paper width x content height + 1 mm), Chromium makes ONE page: no spill onto a blank second page
    const heightMm = (last.bodyBottom / PX_PER_MM) + 1;
    const pdf = await cdp.send('Page.printToPDF', { paperWidth: widthMm / 25.4, paperHeight: heightMm / 25.4, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, preferCSSPageSize: false, printBackground: true });
    const text = Buffer.from(pdf.data, 'base64').toString('latin1');
    expect((text.match(/\/Type\s*\/Page[^s]/g) ?? []).length, 'pages in the PDF').toBe(1);
  }, 60_000);
});
