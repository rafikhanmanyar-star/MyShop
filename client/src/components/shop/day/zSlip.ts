import {validClosing} from '../../../../../server/shared/validClosing';
/**
 * WP-21: the Z-slip of a closed day (80 mm), from its stored Z only — never recomputed — and printing it with an
 * honest outcome. In the desktop app the guarded print answers { ok, reason }; in a browser the print dialog cannot
 * tell, so the person is asked.
 */
import { fmtMoney } from '../../corrections/correctionText';
import type { ShopDay } from '../../../services/shopApi';
import { printDocument, type PrintOutcome } from '../../../services/printer/printDocument';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

/** `title` replaces "Z-slip · Day of …" (a Network/Cloud shift). */
export function zSlipHtml(shopName: string, day: Pick<ShopDay, 'businessDate' | 'openedAt' | 'closedAt' | 'openingCash'|'terminal'|'branch'|'linkedCount'> & {id?:string;cashier?:string|null;openedByName?:string|null}, z: any, title?: string): string {
  if (!validClosing(z,undefined,day.openingCash) || !Number.isFinite(day.openingCash)) throw Error('Saved closing is unavailable or incomplete.');
  const st = z.stats;
  const modern=st.closingLayout===2;
  const scope=st.salesScope;
  const movements=modern || [st.cashCollected,st.khataCashReceived,st.pettyCashUsed].every(x=>x!=null);
  const label=modern?'Daily Closing Report':'Z-slip';
  const cl = z.closing;
  const row = (l: string, v: string) => `<tr><td>${esc(l)}</td><td class="r">${esc(v)}</td></tr>`;
  const tenders = (st.paymentBreakdown ?? []).filter((p:any)=>!/^rider receipts$/i.test(p.method)).map((p: any) => row(String(p.method), fmtMoney(Number(p.amount)))).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="myshop-paper-width-mm" content="80"><title>${label}</title><style>
    @page { margin: 0 } /* 1.2.14: the page size is sent by the app ('80mm auto' is not valid CSS); the paper width is declared in the meta tag above */
    body { width: 72mm; margin: 4mm; font: 12px/1.35 "Segoe UI", Arial, sans-serif; color: #000 }
    h1 { font-size: 15px; margin: 0 0 2px; text-align: center } .c { text-align: center } .r { text-align: right } ${modern?'body{overflow-wrap:anywhere} .r {white-space:nowrap;padding-left:2mm} td:first-child{overflow-wrap:anywhere}':''}
    table { width: 100%; border-collapse: collapse } td { padding: 1px 0 } hr { border: 0; border-top: 1px dashed #000; margin: 5px 0 }
    .b td { font-weight: 700 }
  </style></head><body>
    <h1>${esc(shopName || 'MyShop')}</h1>
    <div class="c">${esc(title ?? `${label} · Day of ${day.businessDate}`)}</div>
    <div class="c">${day.id?'Session '+esc(day.id.slice(0,8).toUpperCase()):''}${(cl.zNumber??st.zNumber??z.zNumber)!=null?' · Z '+esc(String(cl.zNumber??st.zNumber??z.zNumber)):''}</div>
    <div class="c">Current names · ${[day.branch&&'Branch '+day.branch,day.terminal&&'Counter '+day.terminal,(day.openedByName||day.cashier)&&'Operator '+(day.openedByName||day.cashier)].filter(Boolean).map(v=>esc(String(v))).join(' · ')||'Unavailable'}</div>
    ${!modern?'<div class="c">Historical closing · sales detail may be incomplete</div>':''}
    <div class="c">Opened ${esc(new Date(day.openedAt).toLocaleString())}${day.closedAt && Number.isFinite(Date.parse(day.closedAt)) ? `<br>Closed ${esc(new Date(day.closedAt).toLocaleString())}` : modern ? '<br>Closing time unavailable' : ''}</div>
    <hr><table>
      ${scope?row('Counter sales ('+scope.counterCount+')',fmtMoney(scope.counter))+row('Hybrid sales ('+scope.hybridCount+')',fmtMoney(scope.hybrid))+row('Total sales',fmtMoney(scope.total))+row('Invoices',String(scope.count))+row('Units sold',String(scope.units)):
      row(modern?'Counter sales':'Sales', fmtMoney(Number(st.totalSales ?? 0)))+
      row(modern?'Counter invoices':'Receipts', String(st.totalTransactions ?? 0))}
      ${row('Returns', st.totalRefundAmount==null?'Unavailable':(st.refundCount==null?'':st.refundCount+' · ')+fmtMoney(-Number(st.totalRefundAmount)))}
    </table><hr><table>${tenders}</table><hr><table>
      ${row('Opening cash', fmtMoney(day.openingCash))}
      ${movements ? '' : row('Cash breakdown','Incomplete in saved report')}
      ${st.cashCollected!=null ? row('Cash sales', fmtMoney(Number(st.cashCollected))) : ''}
      ${Number(st.riderCashReceived) ? row(modern?'Cash Received from Riders ('+st.riderReceiptCount+')':'Rider cash received'+(day.linkedCount?' ('+day.linkedCount+' linked)':' (count unavailable)'), fmtMoney(Number(st.riderCashReceived))) : ''}
      ${modern&&st.drawerRefunds?row('Cash refunds',fmtMoney(-st.drawerRefunds)):''}
      ${st.khataCashReceived!=null ? row('Khata cash received',fmtMoney(Number(st.khataCashReceived))) : ''}
      ${st.pettyCashUsed!=null ? row('Cash out (expenses)',fmtMoney(-Number(st.pettyCashUsed))) : ''}
      <tr class="b"><td>Expected in drawer</td><td class="r">${esc(fmtMoney(Number(cl.expected)))}</td></tr>
      <tr class="b"><td>${modern?'Actual Cash in Drawer':'Counted'}</td><td class="r">${esc(fmtMoney(Number(cl.actual)))}</td></tr>
      <tr class="b"><td>${modern?'Cash Shortage / Excess':'Variance'}</td><td class="r">${esc(modern?cashDifference(Number(cl.variance)):fmtMoney(Number(cl.variance)))}</td></tr>
    </table>
    ${cl.varianceReason ? `<div>Reason: ${esc(cl.varianceReason)}</div>` : ''}
    <hr><div class="c">Final · this ${label} does not change</div>
  </body></html>`;
}

export function cashDifference(amount:number){
  return Math.abs(amount)<0.005?'Balanced · '+fmtMoney(0):(amount<0?'Shortage':'Excess')+' · '+fmtMoney(Math.abs(amount));
}
export type { PrintOutcome };

/** Desktop: guarded silent print. Browser: the print dialog, then the caller asks whether it printed. */
export function printZSlip(html: string, printerName?: string | null): Promise<PrintOutcome> {
  return printDocument(html, printerName);
}
