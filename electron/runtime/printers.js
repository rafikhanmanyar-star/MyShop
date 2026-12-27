// WP-11: printers on this PC. Pure helpers (tested in runtime.test.js) plus this PC's printer settings, kept in
// <config>\device.json (per machine: each counter has its own printer; receipt *content* stays in the database).
'use strict';
const fs = require('fs');
const path = require('path');

/** Printers that save to a file (they would wait on a hidden Save dialog if printed to silently). */
const FILE_PRINTER = /(print to pdf|\bpdf\b|xps|onenote|\bfax\b)/i;
function isFilePrinter(p) {
  if (!p) return false;
  const port = String(p.options?.['printer-location'] || p.options?.portName || p.portName || '');
  return FILE_PRINTER.test(String(p.name || '')) || /^(FILE:|PORTPROMPT:|NUL:?$)/i.test(port);
}

/** What the app shows in Settings: name, default, and whether it can print silently. */
function describePrinters(list) {
  return (list || []).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault, isFile: isFilePrinter(p), status: p.status ?? null }));
}

/**
 * The printer a print goes to: the name asked for (this PC's setting, else the shop's), else Windows' default.
 * Returns { target } or { reason } — never a file printer, never a guess.
 */
function pickPrinter(list, wanted) {
  const name = String(wanted || '').trim();
  const target = name ? (list || []).find((p) => p.name === name) : (list || []).find((p) => p.isDefault);
  if (!target) return { reason: name ? `Printer "${name}" is not installed on this PC.` : 'No default printer is set on this PC.', printer: name || null };
  if (isFilePrinter(target)) return { reason: `"${target.name}" saves to a file instead of printing. Choose a paper printer in Settings › Printers.`, printer: target.name };
  return { target };
}

// printMethod: 'dialog' (default since 1.2.15) = the Windows print dialog through the page, exactly how v1.1.33 printed;
// 'silent' = no dialog, only when a person picked it. 1.2.14 wrote 'silent' into device.json whenever ANY setting was saved, so a
// stored 'silent' counts only together with printMethodChosen.
const DEVICE_DEFAULTS = Object.freeze({ receiptPrinter: null, paperWidth: 80, copies: 1, printMethod: 'dialog', printMethodChosen: false });
function deviceFile(configDir) {
  return path.join(configDir, 'device.json');
}
function readDeviceSettings(configDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(deviceFile(configDir), 'utf8'));
    return normaliseDevice(raw);
  } catch {
    return { ...DEVICE_DEFAULTS };
  }
}
function normaliseDevice(v) {
  const o = v && typeof v === 'object' ? v : {};
  const printer = typeof o.receiptPrinter === 'string' && o.receiptPrinter.trim() ? o.receiptPrinter.trim().slice(0, 200) : null;
  const width = Number(o.paperWidth) === 58 ? 58 : 80;
  const copies = Math.min(Math.max(parseInt(o.copies, 10) || 1, 1), 5);
  const printMethodChosen = o.printMethodChosen === true;
  const printMethod = printMethodChosen && o.printMethod === 'silent' ? 'silent' : 'dialog';
  return { receiptPrinter: printer, paperWidth: width, copies, printMethod, printMethodChosen };
}
function writeDeviceSettings(configDir, patch) {
  const chose = patch && patch.printMethod !== undefined ? { printMethodChosen: true } : {};
  const next = normaliseDevice({ ...readDeviceSettings(configDir), ...(patch || {}), ...chose });
  fs.mkdirSync(configDir, { recursive: true });
  const tmp = deviceFile(configDir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, deviceFile(configDir));
  return next;
}

module.exports = { FILE_PRINTER, isFilePrinter, describePrinters, pickPrinter, DEVICE_DEFAULTS, readDeviceSettings, writeDeviceSettings, normaliseDevice };
