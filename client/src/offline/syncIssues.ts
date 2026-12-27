/**
 * Changes saved offline that the server later refused for good (WP-17 owner correction 3). They are kept —
 * never silently dropped and never retried — and listed under "Changes not saved" with the server's
 * message and a link to the page where the entry can be fixed or corrected. Only the user discards them.
 */
import { getRejectedProcurement, removePendingProcurement } from '../services/procurementSyncStore';
import { getRejectedExpenses, removePending as removePendingExpense } from '../services/expenseSyncStore';
import { getRejectedAccounting, removePendingAccounting } from '../services/accountingSyncStore';
import { getHeldOrDeclinedSyncJobs, removeSyncJob } from './localDb';

export const SYNC_ISSUES_EVENT = 'myshop:sync-issues-changed';

export function notifySyncIssuesChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SYNC_ISSUES_EVENT));
}

/**
 * A 4xx answer will not change on retry (validation, a posted record, a missing entry). 401 (signed out),
 * 408 and 429 can succeed later, so they stay retryable, as do network errors and 5xx.
 */
export function isPermanentRejection(err: any): boolean {
  const s = Number(err?.status);
  return Number.isFinite(s) && s >= 400 && s < 500 && s !== 401 && s !== 408 && s !== 429;
}

export function rejectionMessage(err: any): string {
  return String(err?.message || err?.error || 'The server refused this change.');
}

export type SyncIssueSource = 'procurement' | 'expense' | 'accounting' | 'sale';

export interface SyncIssue {
  source: SyncIssueSource;
  localId: string;
  label: string;
  message: string;
  createdAt: string;
  /** Page where the entry can be fixed or corrected. */
  route: string;
  routeLabel: string;
  /** False for a sale the server is holding for the owner: it is decided there, not discarded here. */
  canDiscard?: boolean;
}

const amount = (v: unknown) => (Number.isFinite(Number(v)) ? `Rs ${Number(v).toLocaleString('en-US')}` : '');

export async function listSyncIssues(): Promise<SyncIssue[]> {
  const safe = async <T,>(fn: () => Promise<T[]>): Promise<T[]> => fn().catch(() => []);
  const [proc, exp, acc, sales] = await Promise.all([
    safe(getRejectedProcurement), safe(getRejectedExpenses), safe(getRejectedAccounting), safe(getHeldOrDeclinedSyncJobs),
  ]);
  const out: SyncIssue[] = [
    ...proc.map((i) => ({
      source: 'procurement' as const,
      localId: i.localId,
      label: i.action === 'create_purchase_bill' ? `Purchase bill ${i.payload?.billNumber ?? ''} ${amount(i.payload?.totalAmount)}` : `Supplier payment ${amount(i.payload?.amount)}`,
      message: i.error ?? '',
      createdAt: i.createdAt,
      route: '/procurement',
      routeLabel: 'Open Purchases',
    })),
    ...exp.map((i) => ({
      source: 'expense' as const,
      localId: i.localId,
      label: `Expense ${i.payload?.expenseDate ?? ''} ${amount(i.payload?.amount)}`,
      message: i.error ?? '',
      createdAt: i.createdAt,
      route: '/expenses',
      routeLabel: 'Open Expenses',
    })),
    ...acc.map((i) => ({
      source: 'accounting' as const,
      localId: i.localId,
      label: i.action === 'post_journal_entry' ? `Journal entry ${i.payload?.reference ?? ''}` : `Account change (${i.action.replace('_', ' ')})`,
      message: i.error ?? '',
      createdAt: i.createdAt,
      route: '/accounting?tab=ledger',
      routeLabel: 'Open Accounting',
    })),
    ...sales.map((j) => {
      let p: any = {};
      try { p = JSON.parse(j.payloadJson); } catch { /* shown without details */ }
      const blocked = j.syncStatus === 'BLOCKED';
      const held = j.syncStatus === 'HELD';
      return {
        source: 'sale' as const,
        localId: j.localId,
        label: `${blocked ? 'Sale not posted. Keep for reconciliation' : held ? 'Offline sale waiting for the owner' : 'Offline sale declined by the owner'}: ${p.saleNumber ?? ''} ${amount(p.grandTotal)}`,
        message: j.lastError ?? '',
        createdAt: p.createdAt ?? j.createdAt,
        route: '/approvals',
        routeLabel: held ? 'Open Approvals' : 'Open Approvals (declined)',
        canDiscard: !held && !blocked,
      };
    }),
  ];
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Removes one refused change after the user confirmed they no longer need it. */
export async function discardSyncIssue(issue: Pick<SyncIssue, 'source' | 'localId'>): Promise<void> {
  if (issue.source === 'sale') await removeSyncJob(issue.localId);
  else if (issue.source === 'procurement') await removePendingProcurement(issue.localId);
  else if (issue.source === 'expense') await removePendingExpense(issue.localId);
  else await removePendingAccounting(issue.localId);
  notifySyncIssuesChanged();
}
