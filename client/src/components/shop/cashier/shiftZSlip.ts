/**
 * WP-11: a closed shift's Z-slip (Network / Cloud), printed from the figures stored when it closed (the stats of a
 * closed shift are its Z snapshot) — never recomputed. Same layout and printing path as Simple's day (WP-21).
 */
import { shiftsApi, shopApi } from '../../../services/shopApi';
import { zSlipHtml } from '../day/zSlip';
import { printDocument, type PrintOutcome } from '../../../services/printer/printDocument';

export async function shiftZSlipHtml(shopName: string, shiftId: string): Promise<string> {
  const [shift, stats] = await Promise.all([shiftsApi.getById(shiftId), shiftsApi.getStats(shiftId)]);
  if (!shift || shift.status !== 'closed') throw new Error('The shift is not closed, so it has no Z-slip yet.');
  if(shift.id!==shiftId || shift.opening_cash==null || String(shift.opening_cash).trim()==='' || shift.savedClosingAvailable!==true)throw Error('Saved closing is unavailable or incomplete.');
  const n = (v: unknown) => v;
  const z = {
    stats,
    closing: { expected: n(shift.closing_cash_expected), actual: n(shift.closing_cash_actual), variance: n(shift.variance_amount), varianceReason: shift.variance_reason ?? null },
  };
  const who = [shift.terminal_name ?? shift.terminal_code, shift.cashier_name].filter(Boolean).join(' · ');
  return zSlipHtml(
    shopName,
    { businessDate: String(shift.business_date ?? shift.opening_time ?? '').slice(0, 10), openedAt: shift.opening_time, closedAt: shift.closing_time, openingCash: Number(shift.opening_cash) },
    z,
    `${(stats as any).closingLayout===2?'Daily Closing Report · Counter shift':'Shift Z-slip'}${who ? ` · ${who}` : ''}`
  );
}

/** Print a closed shift's Z-slip; the outcome says why it failed. */
export async function printShiftZ(shopName: string, shiftId: string): Promise<PrintOutcome> {
  try {
    const html = await shiftZSlipHtml(shopName, shiftId);
    const settings = await shopApi.getPosSettings().catch(() => null);
    if(await shiftZSlipHtml(shopName,shiftId)!==html)throw Error('Saved closing changed. Open it again.');
    return await printDocument(html, settings?.default_printer_name);
  } catch (e: any) {
    return { ok: false, reason: e?.message || e?.error || 'The Z-slip could not be prepared.' };
  }
}
