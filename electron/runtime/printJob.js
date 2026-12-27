// 1.2.14: what a silent print sends to the printer. Pure helpers (tested in printJob.test.js); main.js applies them.
//
// WHY THIS EXISTS (physical 1.2.13 defect: the thermal printer fed ~2 cm of blank paper and the receipt was not placed correctly):
//  * v1.1.33 (last known good) printed receipts through a hidden iframe + window.print(): the person chose / confirmed the paper in
//    Windows' print dialog, so the driver always knew the paper.
//  * 1.2.x prints silently with webContents.print({ silent: true, margins: none }) and sends NO page size: the driver's default form decides.
//  * The receipt stylesheet cannot tell it the size either: `@page { size: 80mm auto }` is not valid CSS (Chromium ignores the whole rule
//    and falls back to Letter, measured in Electron 28), and `html, body { min-height: 100vh }` tied the printed length to the height of the
//    hidden print window (541 px = 143 mm): a one-line receipt came out 71 mm too long, a 120 mm receipt 23 mm too long.
// So the document now declares its paper width in a <meta> tag, is only as tall as its content, and this module turns the measured
// content height into an explicit page size. Documents without the tag (A4 statements) are printed exactly as before.
'use strict';

const PX_PER_MM = 96 / 25.4;
const MIN_PAPER_MM = 40;
const MAX_PAPER_MM = 120;
/** Never ask for a page shorter than this (a driver may refuse tiny forms). */
const MIN_PAGE_HEIGHT_MM = 20;
/** Added below the measured content so that rounding can never push the last line onto a second (blank) page. */
const SLACK_MICRONS = 1000; // 1 mm

/** The option set of v1.1.33's printReceiptSilent (the last build that printed correctly on the shop's printer). */
const KNOWN_GOOD_OPTIONS = Object.freeze({
  silent: true,
  printBackground: true,
  margins: Object.freeze({ marginType: 'none' }),
  landscape: false,
  color: false,
});

const META = /<meta\s+name=["']myshop-paper-width-mm["']\s+content=["'](\d{2,3})["']/i;

/** Paper width (mm) a document declared, or null when it did not (then no page size is sent). */
function readPaperWidthMm(html) {
  const m = META.exec(String(html || ''));
  const mm = m ? Number(m[1]) : NaN;
  return Number.isFinite(mm) && mm >= MIN_PAPER_MM && mm <= MAX_PAPER_MM ? mm : null;
}

const mmToPx = (mm) => Math.ceil(mm * PX_PER_MM);
const pxToMicrons = (px) => Math.ceil((px * 25400) / 96);

/** Page size in microns (Electron's unit) for a paper width and the measured height of the content. */
function pageSizeMicrons(paperWidthMm, contentHeightPx) {
  const height = Math.max(Number(contentHeightPx) || 0, mmToPx(MIN_PAGE_HEIGHT_MM));
  return { width: Math.round(paperWidthMm * 1000), height: pxToMicrons(height) + SLACK_MICRONS };
}

/**
 * Options for webContents.print. `paperWidthMm` + `contentHeightPx` known -> an explicit page size; otherwise exactly the v1.1.33 options.
 * The printer is always named (this PC's printer setting, else the shop's, else Windows' default): selection is unchanged.
 */
function buildPrintOptions({ deviceName, paperWidthMm, contentHeightPx }) {
  const o = { ...KNOWN_GOOD_OPTIONS, margins: { ...KNOWN_GOOD_OPTIONS.margins } };
  if (deviceName && String(deviceName).trim()) o.deviceName = String(deviceName).trim();
  if (paperWidthMm && contentHeightPx > 0) o.pageSize = pageSizeMicrons(paperWidthMm, contentHeightPx);
  return o;
}

/** One line for logs\print.log: what was sent, so a physical problem can be read from the file instead of guessed. */
function describeJob({ printer, paperWidthMm, contentHeightPx, options, ms, ok, error }) {
  const ps = options && options.pageSize;
  return JSON.stringify({
    at: new Date().toISOString(),
    printer: printer || null,
    declaredPaperMm: paperWidthMm || null,
    contentHeightPx: contentHeightPx || null,
    contentHeightMm: contentHeightPx ? Math.round((contentHeightPx / PX_PER_MM) * 10) / 10 : null,
    sentPageMm: ps ? [ps.width / 1000, Math.round(ps.height / 100) / 10] : 'driver default',
    margins: options && options.margins,
    ms: ms ?? null,
    ok: !!ok,
    error: error || null,
  });
}

module.exports = { KNOWN_GOOD_OPTIONS, MIN_PAGE_HEIGHT_MM, SLACK_MICRONS, readPaperWidthMm, mmToPx, pxToMicrons, pageSizeMicrons, buildPrintOptions, describeJob };
