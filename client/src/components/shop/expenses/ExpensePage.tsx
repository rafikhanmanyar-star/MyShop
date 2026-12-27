/**
 * Expenses (prototype PAGES.expenses; brief §5.6), all editions: KPI row, then tabs Expenses · Categories & budgets ·
 * Recurring · Approvals · Reports. N opens "Add expense". Expense approval is not enforced in this version, so the
 * Approvals tab explains that and everything posts directly.
 */
import React, { useState, useEffect, useCallback } from 'react';
import ExpensesTab from './ExpensesTab';
import ExpenseReportsTab from './ExpenseReportsTab';
import ExpenseCategoriesTab from './ExpenseCategoriesTab';
import ExpenseRecurringTab from './ExpenseRecurringTab';
import ExpenseKpis from './ExpenseKpis';
import { processQueue, subscribeToOnline, isOnline } from '../../../services/expenseSyncService';
import PageLayout from '../../ui/PageLayout';
import SegmentedTabs from '../../ui/SegmentedTabs';
import EmptyState from '../../ui/EmptyState';
import { Unavailable } from '../../../pages/settings/SettingsKit';
import { useShellAction } from '../../shell/ShellContext';

type TabId = 'expenses' | 'categories' | 'recurring' | 'approvals' | 'reports';

const tabs: { id: TabId; label: string }[] = [
  { id: 'expenses', label: 'Expenses' },
  { id: 'categories', label: 'Categories & budgets' },
  { id: 'recurring', label: 'Recurring' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'reports', label: 'Reports' },
];

const ExpensePage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('expenses');
  const [listKey, setListKey] = useState(0);
  const [openAddSignal, setOpenAddSignal] = useState(0);

  const bumpList = useCallback(() => {
    setListKey((k) => k + 1);
  }, []);

  const openAdd = useCallback(() => {
    setActiveTab('expenses');
    setOpenAddSignal((n) => n + 1);
  }, []);

  // Command palette → "Add expense"
  useShellAction('new', openAdd);

  // N → Add expense (not while typing, and not over another dialog)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'n' && e.key !== 'N') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('input, select, textarea, [contenteditable="true"]')) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      openAdd();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openAdd]);

  useEffect(() => {
    const runSync = () => {
      processQueue().then((r) => {
        if (r.succeeded > 0) bumpList();
      });
    };
    if (isOnline()) runSync();
    const unsubscribe = subscribeToOnline(runSync);
    return unsubscribe;
  }, [bumpList]);

  return (
    <PageLayout subtitle="Every expense goes to a category, and every category posts to one ledger head. Owner drawings are kept out of profit.">
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <ExpenseKpis refreshKey={listKey} />
        <SegmentedTabs
          label="Expense sections"
          idPrefix="expenses"
          value={activeTab}
          onChange={setActiveTab}
          className="self-start"
          items={tabs}
        />
        <div id={`expenses-panel-${activeTab}`} role="tabpanel" aria-labelledby={`expenses-tab-${activeTab}`} className="min-h-0 flex-1">
          {activeTab === 'expenses' && <ExpensesTab refreshKey={listKey} openAddSignal={openAddSignal} onChanged={bumpList} />}
          {activeTab === 'categories' && <ExpenseCategoriesTab refreshKey={listKey} />}
          {activeTab === 'recurring' && <ExpenseRecurringTab onPosted={bumpList} />}
          {activeTab === 'approvals' && (
            <div className="rounded-[14px] border border-border bg-surface-1 shadow-sm" data-owner="WP-16">
              <EmptyState
                title="Expense approvals are off"
                description={
                  <>
                    Expenses entered by the owner or accountant post straight to the books.{' '}
                    <Unavailable owner="WP-16">Not available yet: holding cashier expenses as pending until the owner or accountant approves them.</Unavailable>
                  </>
                }
              />
            </div>
          )}
          {activeTab === 'reports' && <ExpenseReportsTab />}
        </div>
      </div>
    </PageLayout>
  );
};

export default ExpensePage;
