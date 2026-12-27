/**
 * The purchase bill as a page (prototype `billPage`): header (back, title, draft badge, saved time,
 * Save draft, Post), meta row, sticky scan bar, full-height line table with a side panel (totals,
 * payment, posting options, draft info) and a footer (Back, Discard, Save draft, Post · Ctrl+Enter).
 * Layout only: every save / post handler comes from the purchase bills section unchanged.
 */
import React, { useEffect } from 'react';
import { ArrowLeft } from 'lucide-react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';

export type BillPageMode = 'new' | 'draft' | 'correction';

export interface BillPageProps {
  mode: BillPageMode;
  title: string;
  billNumber: string;
  savedAt: string | null;
  loading: boolean;
  saveBlocked: string | null;
  meta: React.ReactNode;
  notice?: React.ReactNode;
  scan: React.ReactNode;
  newItem?: React.ReactNode;
  lines: React.ReactNode;
  lineCount: number;
  unitCount: number;
  side: React.ReactNode;
  onBack: () => void;
  onDiscard: () => void;
  onSaveDraft: () => void;
  onPost: () => void;
  onReviewCorrection: () => void;
}

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

export default function BillPage(p: BillPageProps) {
  const correction = p.mode === 'correction';
  const blocked = p.loading || !!p.saveBlocked;
  const primary = correction ? p.onReviewCorrection : p.onPost;
  // As before: a correction is only reviewed here (nothing is saved yet), so only a running request blocks it.
  const primaryBlocked = correction ? p.loading : blocked;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !primaryBlocked) {
        e.preventDefault();
        primary();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [primaryBlocked, primary]);

  const saveDraftBtn = (size: 'sm' | 'md') =>
    !correction && (
      <Button type="button" size={size} variant="secondary" disabled={blocked} title={p.saveBlocked ?? undefined} onClick={p.onSaveDraft}>
        {p.loading ? 'Saving…' : 'Save draft'}
      </Button>
    );
  const postBtn = (size: 'sm' | 'lg') => (
    <Button type="button" size={size} disabled={primaryBlocked} title={correction ? undefined : p.saveBlocked ?? undefined} onClick={primary} kbd={size === 'lg' ? 'Ctrl Enter' : undefined}>
      {correction ? (p.loading ? 'Checking…' : 'Review correction') : p.loading ? 'Posting…' : 'Post bill'}
    </Button>
  );

  return (
    <div className="flex min-h-full flex-1 flex-col" data-testid="bill-page">
      <div className="flex flex-wrap items-center gap-3 border-b border-border bg-surface-1 px-4 py-2.5">
        <Button type="button" size="sm" variant="ghost" onClick={p.onBack} aria-label="Back to bills">
          <ArrowLeft aria-hidden className="size-4" />
        </Button>
        <h1 className="text-base font-semibold text-fg">{p.title}</h1>
        <Badge tone="muted">
          {p.billNumber ? `#${p.billNumber}` : ''}
          {p.mode === 'correction' ? ' · posted' : ' · draft'}
        </Badge>
        {p.savedAt && <span className="text-caption text-fg-subtle">saved on this PC {time(p.savedAt)}</span>}
        <div className="ml-auto flex items-center gap-2">
          {saveDraftBtn('sm')}
          {postBtn('sm')}
        </div>
      </div>
      <div className="border-b border-border bg-surface-1 px-4 py-2.5">{p.meta}</div>
      {p.notice}
      <div className="sticky top-0 z-10">{p.scan}</div>
      <div className="grid min-h-0 flex-1 lg:grid-cols-[1fr_300px]">
        <div className="min-w-0 overflow-auto bg-surface-1">
          {p.newItem}
          {p.lines}
          <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
            <Button type="button" size="sm" variant="ghost" disabled title="Not available yet: add a blank line" data-owner="WP-15">
              + Add line manually
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled title="Not available yet: import lines from Excel" data-owner="WP-15">
              Import lines from Excel
            </Button>
            <span className="ml-auto text-caption text-fg-subtle">
              {p.lineCount} line{p.lineCount === 1 ? '' : 's'} · {p.unitCount} unit{p.unitCount === 1 ? '' : 's'}
            </span>
          </div>
        </div>
        <aside className="flex flex-col gap-2.5 border-t border-border bg-surface-2 p-3 lg:border-l lg:border-t-0">{p.side}</aside>
      </div>
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border bg-surface-1 px-4 py-2.5">
        <Button type="button" variant="ghost" onClick={p.onBack}>
          <ArrowLeft aria-hidden className="size-4" />
          Back to bills
        </Button>
        <span className="hidden text-caption text-fg-muted md:inline">
          {correction
            ? 'Posted bills are never changed in place: review shows the reversal and the corrected bill.'
            : p.mode === 'draft'
              ? 'Save draft keeps your changes; only posting changes stock and the ledger.'
              : 'This bill is kept on this PC as you type. Save draft to continue it from any computer.'}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {!correction && (
            <Button type="button" variant="ghost" className="text-danger" disabled={p.loading} onClick={p.onDiscard}>
              Discard
            </Button>
          )}
          {saveDraftBtn('md')}
          {postBtn('lg')}
        </div>
      </div>
    </div>
  );
}
