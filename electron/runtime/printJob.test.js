// 1.2.14 receipt printer regression (physical 1.2.13: ~2 cm of blank paper, receipt not placed correctly).
// Pure tests of what a silent print sends; the layout itself is proven in real Chromium by client/src/services/receipt/receiptLayout.browser.test.ts.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const printJob = require('./printJob');

/** The exact option set of v1.1.33's printReceiptSilent (electron/main.js at tag v1.1.33): the last build that printed correctly on the shop's printer. */
const V1_1_33_OPTIONS = { silent: true, printBackground: true, margins: { marginType: 'none' }, landscape: false, color: false };

test('printer configuration: the options of the known-good build are unchanged (printer name, margins none, background, colour, orientation)', () => {
  assert.deepEqual(printJob.KNOWN_GOOD_OPTIONS, V1_1_33_OPTIONS);
  // a document that declares no paper (an A4 statement) is printed EXACTLY as v1.1.33 printed: no page size is added
  assert.deepEqual(printJob.buildPrintOptions({ deviceName: 'XP-80C' }), { ...V1_1_33_OPTIONS, deviceName: 'XP-80C' });
  assert.deepEqual(printJob.buildPrintOptions({ deviceName: '  XP-80C  ', paperWidthMm: null, contentHeightPx: 0 }), { ...V1_1_33_OPTIONS, deviceName: 'XP-80C' });
  // printer selection is untouched: no name, no deviceName (Windows' default printer decides, as before)
  assert.equal('deviceName' in printJob.buildPrintOptions({}), false);
});

test('a receipt that declares its paper gets ONE explicit page: its paper width x its measured height (+1 mm), nothing else changes', () => {
  const o = printJob.buildPrintOptions({ deviceName: 'XP-80C', paperWidthMm: 80, contentHeightPx: 288 /* 76.2 mm */ });
  assert.deepEqual({ ...o, pageSize: undefined }, { ...V1_1_33_OPTIONS, deviceName: 'XP-80C', pageSize: undefined });
  assert.equal(o.pageSize.width, 80000); // microns
  assert.equal(o.pageSize.height, Math.ceil((288 * 25400) / 96) + printJob.SLACK_MICRONS);
  assert.equal(o.pageSize.height - Math.ceil((288 * 25400) / 96), 1000, 'exactly 1 mm below the content: no 2 cm of blank paper');
  assert.equal(printJob.buildPrintOptions({ paperWidthMm: 58, contentHeightPx: 288 }).pageSize.width, 58000);
});

test('no blank page and no tiny form: the page is never shorter than the content and never absurdly short', () => {
  for (const px of [1, 50, 288, 1000, 2400]) {
    const { height } = printJob.pageSizeMicrons(80, px);
    assert.ok(height >= Math.ceil((px * 25400) / 96) + printJob.SLACK_MICRONS, `${px}px content fits its page`);
    assert.ok(height <= Math.max(printJob.pxToMicrons(px), printJob.pxToMicrons(printJob.mmToPx(printJob.MIN_PAGE_HEIGHT_MM))) + printJob.SLACK_MICRONS, `${px}px: nothing but the 1 mm slack is added`);
  }
  assert.ok(printJob.pageSizeMicrons(80, 1).height >= 20000, 'never below 20 mm (a driver may refuse a tiny form)');
});

test('the paper width a document declares is read, and anything unreasonable is ignored', () => {
  assert.equal(printJob.readPaperWidthMm('<head><meta charset="utf-8"><meta name="myshop-paper-width-mm" content="80"><style>'), 80);
  assert.equal(printJob.readPaperWidthMm('<meta name="myshop-paper-width-mm" content="58">'), 58);
  assert.equal(printJob.readPaperWidthMm('<meta name=\'myshop-paper-width-mm\' content=\'80\'>'), 80);
  for (const bad of ['<p>A4 statement</p>', '<meta name="myshop-paper-width-mm" content="5">', '<meta name="myshop-paper-width-mm" content="900">', '', null, undefined]) assert.equal(printJob.readPaperWidthMm(bad), null);
});

test('the print log line says what was sent (so a physical problem is read from logs\\print.log, not guessed)', () => {
  const opts = printJob.buildPrintOptions({ deviceName: 'XP-80C', paperWidthMm: 80, contentHeightPx: 288 });
  const line = JSON.parse(printJob.describeJob({ printer: 'XP-80C', paperWidthMm: 80, contentHeightPx: 288, options: opts, ms: 1700, ok: true }));
  assert.equal(line.printer, 'XP-80C');
  assert.deepEqual(line.sentPageMm, [80, 77.2]);
  assert.equal(line.declaredPaperMm, 80);
  assert.equal(line.ok, true);
  const plain = JSON.parse(printJob.describeJob({ printer: null, options: printJob.buildPrintOptions({}), ok: false, error: 'x' }));
  assert.equal(plain.sentPageMm, 'driver default');
});

test('main.js prints through the tested module, one print at a time, and keeps the printer selection code', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /printJob\.buildPrintOptions\(/);
  assert.match(src, /printJob\.readPaperWidthMm\(/);
  assert.match(src, /let printChain = Promise\.resolve\(\);/, 'prints are sent one after the other');
  assert.match(src, /print\.log/, 'what was sent is logged');
  // Electron throws for a page size it cannot use (measured: "height and width properties must be minimum 352 microns"): the receipt is then
  // printed once the v1.1.33 way (no page size) instead of being lost, and print.log says so
  assert.match(src, /retry without page size/);
  assert.match(src, /buildPrintOptions\(\{ deviceName: printerName \}\)/);
  // the old hard-coded option block is gone from main.js (it lives, tested, in printJob.js)
  assert.equal(/margins:\s*\{\s*marginType:\s*'none'\s*\}/.test(src), false);
  // printer selection is untouched
  assert.match(src, /printersMod\.pickPrinter\(await installedPrinters\(\), wanted\)/);
  assert.match(src, /readDeviceSettings\(deviceConfigDir\(\)\)\.receiptPrinter \|\| printerName/);
});
