/**
 * Advanced: the existing ledger views, unchanged — finance dashboard, general ledger (journals), financial
 * statements (P&L, balance sheet), chart of accounts — plus the manual journal and the trial balance report.
 */
import React, { useRef } from 'react';
import { Link } from 'react-router-dom';
import { Download, FilePlus2 } from 'lucide-react';
import AccountingDashboard from '../AccountingDashboard';
import GeneralLedger from '../GeneralLedger';
import FinancialStatements from '../FinancialStatements';
import ChartOfAccounts from '../ChartOfAccounts';
import Button from '../../../ui/Button';
import SegmentedTabs from '../../../ui/SegmentedTabs';

export type AdvancedView = 'dashboard' | 'ledger' | 'statements' | 'accounts';

const VIEWS: { id: AdvancedView; label: string }[] = [
  { id: 'dashboard', label: 'Finance dashboard' },
  { id: 'ledger', label: 'Journal entries' },
  { id: 'statements', label: 'Profit & loss and balance sheet' },
  { id: 'accounts', label: 'Chart of accounts' },
];

export default function AdvancedTab({
  view,
  onView,
  ledgerAccountId,
  ledgerCashBankOnly,
  onOpenLedgerAccount,
  onOpenCashBank,
  onManualJournal,
}: {
  view: AdvancedView;
  onView: (v: AdvancedView) => void;
  ledgerAccountId: string;
  ledgerCashBankOnly: boolean;
  onOpenLedgerAccount: (chartAccountId: string) => void;
  onOpenCashBank: () => void;
  onManualJournal: () => void;
}) {
  const ledgerCsvExportRef = useRef<(() => void) | null>(null);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div role="note" className="rounded-lg border border-border bg-surface-2 px-3.5 py-2.5 text-sm text-fg-muted">
        For accountants: the chart of accounts, journal entries and statements. Everything on the other tabs comes from these same
        postings, so both views always agree.
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs label="Advanced views" idPrefix="acc-adv" items={VIEWS} value={view} onChange={onView} />
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/dashboard/reports/financial/trial-balance" className="text-sm font-medium text-brand hover:underline">
            Trial balance
          </Link>
          {view === 'ledger' && (
            <Button size="sm" variant="secondary" onClick={() => ledgerCsvExportRef.current?.()}>
              <Download className="size-4" aria-hidden />
              Export CSV
            </Button>
          )}
          <Button size="sm" onClick={onManualJournal}>
            <FilePlus2 className="size-4" aria-hidden />
            Manual journal
          </Button>
        </div>
      </div>

      <section
        id={`acc-adv-panel-${view}`}
        role="tabpanel"
        aria-labelledby={`acc-adv-tab-${view}`}
        className={`flex min-h-0 flex-1 flex-col ${view === 'ledger' ? 'overflow-hidden' : 'overflow-y-auto'}`}
      >
        {view === 'dashboard' && <AccountingDashboard onOpenCashBankReconciliation={onOpenCashBank} onOpenLedgerAccount={onOpenLedgerAccount} />}
        {view === 'ledger' && (
          <GeneralLedger
            initialAccountId={ledgerAccountId}
            cashBankOnly={ledgerCashBankOnly}
            onExportCsvReady={(fn) => {
              ledgerCsvExportRef.current = fn;
            }}
            onRequestManualJournal={onManualJournal}
          />
        )}
        {view === 'statements' && <FinancialStatements />}
        {view === 'accounts' && <ChartOfAccounts onLedger={onOpenLedgerAccount} />}
      </section>
    </div>
  );
}
