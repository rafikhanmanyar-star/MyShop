/**
 * Accounting (all editions): plain tabs — Overview, Sales, Expenses, Purchases — for a chosen month, and Advanced
 * holding the existing ledger views (finance dashboard, journal entries, statements, chart of accounts, manual journal).
 *
 * URL: `?tab=sales|expenses|purchases` (Overview has none), `?month=YYYY-MM`. The Advanced views keep their old
 * links: `?tab=advanced` (finance dashboard), `?tab=ledger` (+ `account`, `cashBank=1`), `?tab=statements`,
 * `?tab=accounts`.
 */
import React, { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AccountingProvider } from '../../context/AccountingContext';
import PageLayout from '../ui/PageLayout';
import SegmentedTabs from '../ui/SegmentedTabs';
import Button from '../ui/Button';
import ExpenseFormModal from './expenses/ExpenseFormModal';
import OverviewTab from './accounting/simple/OverviewTab';
import SalesTab from './accounting/simple/SalesTab';
import ExpensesTab from './accounting/simple/ExpensesTab';
import PurchasesTab from './accounting/simple/PurchasesTab';
import AdvancedTab, { type AdvancedView } from './accounting/simple/AdvancedTab';
import ManualJournalModal from './accounting/simple/ManualJournalModal';
import MonthPicker from './accounting/simple/MonthPicker';
import { isMonthKey, monthKeyOf, monthRange } from './accounting/simple/month';

type MainTab = 'overview' | 'sales' | 'expenses' | 'purchases' | 'advanced';

const TABS: { id: MainTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'sales', label: 'Sales' },
  { id: 'expenses', label: 'Expenses' },
  { id: 'purchases', label: 'Purchases' },
  { id: 'advanced', label: 'Advanced (ledger)' },
];

const ADVANCED_PARAM: Record<AdvancedView, string> = { dashboard: 'advanced', ledger: 'ledger', statements: 'statements', accounts: 'accounts' };

function readTab(p: URLSearchParams): { tab: MainTab; view: AdvancedView } {
  const t = p.get('tab');
  if (t === 'ledger' || p.get('account') || p.get('cashBank') === '1') return { tab: 'advanced', view: 'ledger' };
  if (t === 'statements' || t === 'accounts') return { tab: 'advanced', view: t };
  if (t === 'advanced' || t === 'dashboard') return { tab: 'advanced', view: 'dashboard' };
  if (t === 'sales' || t === 'expenses' || t === 'purchases') return { tab: t, view: 'dashboard' };
  return { tab: 'overview', view: 'dashboard' };
}

const AccountingContent: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const { tab, view } = readTab(searchParams);
  const thisMonth = monthKeyOf(new Date());
  const monthParam = searchParams.get('month');
  const month = isMonthKey(monthParam) && monthParam <= thisMonth ? monthParam : thisMonth;
  const range = useMemo(() => monthRange(month), [month]);
  const [journalOpen, setJournalOpen] = useState(false);
  const [expenseOpen, setExpenseOpen] = useState(false);
  const [version, setVersion] = useState(0);

  const update = useCallback(
    (fn: (next: URLSearchParams) => void) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          fn(next);
          return next;
        },
        { replace: true }
      ),
    [setSearchParams]
  );

  const setTab = (t: MainTab) =>
    update((next) => {
      next.delete('account');
      next.delete('cashBank');
      next.delete('revenue');
      if (t === 'overview') next.delete('tab');
      else next.set('tab', t);
    });

  const setView = (v: AdvancedView) =>
    update((next) => {
      next.set('tab', ADVANCED_PARAM[v]);
      if (v !== 'dashboard') next.delete('revenue');
      if (v !== 'ledger') {
        next.delete('account');
        next.delete('cashBank');
      }
    });

  const setMonth = (m: string) =>
    update((next) => {
      if (m === thisMonth) next.delete('month');
      else next.set('month', m);
    });

  const openLedgerForAccount = useCallback(
    (chartAccountId: string) =>
      update((next) => {
        next.set('tab', 'ledger');
        next.set('account', chartAccountId);
        next.delete('cashBank');
        next.delete('revenue');
      }),
    [update]
  );

  const openCashBankReconciliation = useCallback(
    () =>
      update((next) => {
        next.set('tab', 'ledger');
        next.set('cashBank', '1');
        next.delete('account');
        next.delete('revenue');
      }),
    [update]
  );

  const panelKey = `${tab}:${month}:${version}`;

  return (
    <PageLayout>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs label="Accounting sections" idPrefix="acc" items={TABS} value={tab} onChange={setTab} className="max-w-full overflow-x-auto" />
        {tab !== 'advanced' && (
          <div className="flex flex-wrap items-center gap-2">
            <MonthPicker value={month} onChange={setMonth} />
            <Button onClick={() => setExpenseOpen(true)}>+ Add expense</Button>
          </div>
        )}
      </div>
      <section
        id={`acc-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`acc-tab-${tab}`}
        className={`flex min-h-0 flex-1 flex-col ${tab === 'advanced' ? '' : 'overflow-y-auto'}`}
      >
        {tab === 'overview' && <OverviewTab key={panelKey} range={range} onSeeExpenses={() => setTab('expenses')} />}
        {tab === 'sales' && <SalesTab key={panelKey} range={range} />}
        {tab === 'expenses' && <ExpensesTab key={panelKey} range={range} />}
        {tab === 'purchases' && <PurchasesTab key={panelKey} range={range} />}
        {tab === 'advanced' && (
          <AdvancedTab
            view={view}
            onView={setView}
            ledgerAccountId={searchParams.get('account') || ''}
            ledgerCashBankOnly={searchParams.get('cashBank') === '1'}
            onOpenLedgerAccount={openLedgerForAccount}
            onOpenCashBank={openCashBankReconciliation}
            onManualJournal={() => setJournalOpen(true)}
          />
        )}
      </section>

      <ManualJournalModal isOpen={journalOpen} onClose={() => setJournalOpen(false)} />
      <ExpenseFormModal
        isOpen={expenseOpen}
        onClose={() => setExpenseOpen(false)}
        onSaved={() => {
          setExpenseOpen(false);
          setVersion((v) => v + 1);
        }}
      />
    </PageLayout>
  );
};

const AccountingPage: React.FC = () => {
  return (
    <AccountingProvider>
      <AccountingContent />
    </AccountingProvider>
  );
};

export default AccountingPage;
