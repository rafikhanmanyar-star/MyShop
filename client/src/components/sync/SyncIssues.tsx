import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Drawer from '../ui/Drawer';
import Button from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { hasFeature } from '../../config/edition';
import { useAuth } from '../../context/AuthContext';
import { discardSyncIssue, listSyncIssues, SYNC_ISSUES_EVENT, type SyncIssue } from '../../offline/syncIssues';

/**
 * Status-bar chip "N changes not saved" and its drawer: offline changes the server refused for good.
 * Each shows the server's message and a link to the page to fix or correct the entry; Discard asks first.
 */
export default function SyncIssues() {
  const [issues, setIssues] = useState<SyncIssue[]>([]);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { user } = useAuth();

  const load = useCallback(() => {
    listSyncIssues().then(setIssues).catch(() => setIssues([]));
  }, []);
  useEffect(() => {
    load();
    window.addEventListener(SYNC_ISSUES_EVENT, load);
    window.addEventListener('myshop:sync:done', load);
    return () => {
      window.removeEventListener(SYNC_ISSUES_EVENT, load);
      window.removeEventListener('myshop:sync:done', load);
    };
  }, [load]);

  if (issues.length === 0) return null;
  const isOwner = user?.role === 'admin';
  const discard = async (i: SyncIssue) => {
    const declinedSale = i.source === 'sale';
    const ok = await confirm({
      title: declinedSale ? 'Dismiss this declined sale?' : 'Discard this change?',
      body: declinedSale
        ? `${i.label.trim()}: the owner declined it and the server keeps that record. Dismissing only removes it from this till.`
        : `${i.label.trim()} was never saved on the server. Discarding removes the only copy on this device.`,
      confirmLabel: declinedSale ? 'Dismiss' : 'Discard',
      tone: 'danger',
    });
    if (ok) await discardSyncIssue(i);
  };

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="rounded-[6px] bg-danger-soft px-2 py-0.5 text-tiny font-semibold text-danger">
        {issues.length} {issues.length === 1 ? 'change' : 'changes'} not saved
      </button>
      <Drawer open={open} onClose={() => setOpen(false)} title="Changes not saved">
        <p className="mb-3 text-meta text-fg-muted">
          Review these offline changes before entering anything again. Kept sales are checked again at sync. Preserve this device until the owner verifies the records.
        </p>
        <ul className="flex flex-col gap-2.5">
          {issues.map((i) => (
            <li key={`${i.source}-${i.localId}`} className="rounded-md border border-border bg-surface-1 px-3 py-2.5">
              <b className="block text-sm text-fg">{i.label.trim()}</b>
              <p className="mt-0.5 text-meta text-danger">{i.message}</p>
              <p className="text-caption text-fg-subtle">Saved {new Date(i.createdAt).toLocaleString('en-GB')}</p>
              <div className="mt-2 flex gap-2">
                {i.source === 'sale' && !hasFeature('heldSaleReview') ? (
                  <span className="text-caption text-fg-muted">Held-sale decisions are unavailable here. Ask the owner to reconcile the sale.</span>
                ) : i.source === 'sale' && !isOwner ? (
                  <span className="text-caption text-fg-muted">The owner decides this in Approvals; nothing to do on this till.</span>
                ) : (
                  <Button size="sm" onClick={() => (setOpen(false), navigate(i.route))}>
                    {i.routeLabel}
                  </Button>
                )}
                {i.canDiscard !== false && (
                  <Button size="sm" variant="secondary" onClick={() => void discard(i)}>
                    {i.source === 'sale' ? 'Dismiss…' : 'Discard…'}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Drawer>
    </>
  );
}
