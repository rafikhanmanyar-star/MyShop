/** Bill page side panel: totals, pay now, what happens on posting, and where the draft is kept. */
import React from 'react';
import { NotYet } from './purchasesUi';
import { money } from './purchasesModel';

export interface BillSidePanelProps {
  currencyLabel: string;
  subtotal: number;
  tax: number;
  total: number;
  /** PaymentSelector (hidden for a posted bill being corrected). */
  payment?: React.ReactNode;
  /** WP-21-D7: the drawer / safe choice when paying now in cash. */
  cashSource?: React.ReactNode;
  paidNow: number;
  dueDate: string;
  mode: 'new' | 'draft' | 'correction';
  changedPrices: number;
  shareAfterPost: boolean;
  onShareAfterPost: (v: boolean) => void;
  savedAt: string | null;
}

const Row = ({ k, v, strong }: { k: React.ReactNode; v: React.ReactNode; strong?: boolean }) => (
  <div className="flex items-center justify-between gap-2 py-1 text-sm">
    <span className={strong ? 'font-semibold text-fg' : 'text-fg-muted'}>{k}</span>
    <span className={`font-mono tabular-nums ${strong ? 'text-xl font-semibold text-fg' : 'text-fg'}`}>{v}</span>
  </div>
);

const Box = ({ title, children, extra }: { title: string; children: React.ReactNode; extra?: React.ReactNode }) => (
  <section className="overflow-hidden rounded-lg border border-border bg-surface-1">
    <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm font-semibold text-fg">
      {title}
      {extra}
    </div>
    <div className="px-3 py-2">{children}</div>
  </section>
);

export default function BillSidePanel(p: BillSidePanelProps) {
  const onAccount = Math.max(0, p.total - p.paidNow);
  const check = 'size-4 accent-[var(--brand)] dark:[color-scheme:dark]';
  return (
    <>
      <Box title="Totals">
        <Row k="Subtotal" v={money(p.subtotal)} />
        {p.tax !== 0 && <Row k="Tax" v={money(p.tax)} />}
        <Row k="Discount" v={<span className="text-fg-subtle">—</span>} />
        <Row k="Freight / other" v={<span className="text-fg-subtle">—</span>} />
        <NotYet owner="WP-15" className="block pb-1">discount and freight on a bill</NotYet>
        <div className="border-t border-border pt-1">
          <Row k="Total" v={`${p.currencyLabel} ${money(p.total)}`} strong />
        </div>
        {p.payment && <div className="mt-2 border-t border-border pt-2.5">{p.payment}</div>}
        {p.cashSource && <div className="mt-2.5">{p.cashSource}</div>}
        {p.mode !== 'correction' && (
          <Row k="On account" v={`${money(onAccount)}${p.dueDate && onAccount > 0 ? ` · due ${p.dueDate}` : ''}`} />
        )}
      </Box>
      <Box title="On posting">
        <div className="flex flex-col gap-1.5 text-sm text-fg">
          <label className="flex items-center gap-2"><input type="checkbox" className={check} checked disabled readOnly /> Add stock to inventory</label>
          <label className="flex items-center gap-2">
            <input type="checkbox" className={check} checked disabled readOnly /> Update selling prices{p.changedPrices ? ` (${p.changedPrices} changed)` : ''}
          </label>
          <label className="flex items-center gap-2 text-fg-muted" data-owner="WP-11"><input type="checkbox" className={check} disabled /> Print barcode labels</label>
          <label className="flex items-center gap-2 text-fg-muted" data-owner="WP-15"><input type="checkbox" className={check} disabled /> Attach invoice photo</label>
          <NotYet owner="WP-11">printing labels and attaching a photo</NotYet>
          {p.mode !== 'correction' && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className={`${check} mt-0.5`} checked={p.shareAfterPost} onChange={(e) => p.onShareAfterPost(e.target.checked)} />
              Share the bill as a PDF on WhatsApp after posting
            </label>
          )}
        </div>
      </Box>
      <Box title={p.mode === 'correction' ? 'Posted bill' : 'Draft'}>
        <div className="flex flex-col gap-1 text-caption text-fg-muted [&>div]:border-b [&>div]:border-dashed [&>div]:border-border [&>div]:py-1">
          {p.mode === 'correction' ? (
            <div>Changes post as a reversal and a corrected bill; the original stays in the list.</div>
          ) : (
            <>
              <div>
                {p.mode === 'draft'
                  ? 'A saved draft: Save draft again after changes'
                  : p.savedAt
                    ? `Kept on this PC · ${new Date(p.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : 'Kept on this PC as you type'}
              </div>
              <div>Save draft keeps it in Drafts for anyone with purchase rights</div>
              <div>Only posting changes stock and the ledger</div>
              <NotYet owner="WP-15">saving to the server automatically</NotYet>
            </>
          )}
        </div>
      </Box>
    </>
  );
}
