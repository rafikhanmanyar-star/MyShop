/**
 * Categories & budgets (prototype PAGES.expenses → "cats"): each category maps to one ledger head. Table with this
 * month's actual, budget meter (budgets are not stored yet), repeats (from recurring reminders), Edit / Archive;
 * by-category bars and the last 6 months.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Button from '../../ui/Button';
import Badge from '../../ui/Badge';
import Card from '../../ui/Card';
import { Unavailable } from '../../../pages/settings/SettingsKit';
import { accountingApi, expensesApi } from '../../../services/shopApi';
import { useAuth } from '../../../context/AuthContext';
import { showAppToast } from '../../../utils/appToast';
import ExpenseCategoryModal from './ExpenseCategoryModal';
import { CategoryBars, MonthColumns } from './ExpenseCharts';
import { loadSixMonthTrend } from './ExpenseKpis';
import { frequencyLabel, money, monthRange, recurringApi, type RecurringExpense } from './expensePageApi';

export default function ExpenseCategoriesTab({ refreshKey = 0 }: { refreshKey?: number }) {
  const { user } = useAuth();
  const isOwner = user?.role === 'admin'; // the server lets only the owner add or change categories
  const [categories, setCategories] = useState<any[]>([]);
  const [heads, setHeads] = useState<{ id: string; name: string; code?: string }[]>([]);
  const [actual, setActual] = useState<Map<string, number>>(new Map());
  const [recurring, setRecurring] = useState<RecurringExpense[]>([]);
  const [trend, setTrend] = useState<{ label: string; total: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modal, setModal] = useState<{ open: boolean; category: any | null }>({ open: false, category: null });

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    const m = monthRange(0);
    Promise.all([
      expensesApi.getCategories(true),
      accountingApi.getAccounts().catch(() => []),
      expensesApi.reports.categoryWise(m.from, m.to).catch(() => []),
      recurringApi.list().catch(() => []),
      loadSixMonthTrend(),
    ])
      .then(([c, acc, cw, rec, t]) => {
        setCategories(Array.isArray(c) ? c : []);
        setHeads((Array.isArray(acc) ? acc : []).filter((a: any) => a.expense_eligible===true && a.type === 'Expense').map((a: any) => ({ id: a.id, name: a.name, code: a.code })));
        setActual(new Map((Array.isArray(cw) ? cw : []).map((r: any) => [r.categoryId ?? '', Number(r.total) || 0])));
        setRecurring(Array.isArray(rec) ? rec : []);
        setTrend(t);
      })
      .catch((e) => setError(e?.response?.data?.error || e?.error || e?.message || 'Could not load categories.'))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load, refreshKey]);

  const headName = (cat: any) => {
    const h = heads.find((a) => a.id === cat.accountId);
    return h ? `${h.code ? `${h.code} ` : ''}${h.name}` : cat.accountCode ?? '—';
  };
  const repeats = (catId: string) => {
    const r = recurring.filter((x) => x.categoryId === catId);
    return r.length ? r.map((x) => `Every ${frequencyLabel(x.frequency).toLowerCase()} · ${money(x.amount)}`).join(', ') : '—';
  };
  const bars = useMemo(
    () => categories.map((c) => ({ name: c.name, total: actual.get(c.id) ?? 0 })).filter((r) => r.total > 0).sort((a, b) => b.total - a.total),
    [categories, actual],
  );

  const archive = async (cat: any) => {
    const toActive = cat.isActive === false;
    try {
      await expensesApi.updateCategory(cat.id, { isActive: toActive });
      showAppToast(toActive ? `Category “${cat.name}” restored` : `Category “${cat.name}” archived (can be restored)`, 'success');
      load();
    } catch (err: any) {
      setError(err?.response?.data?.error || err?.error || err?.message || 'Update failed');
    }
  };

  const month = monthRange(0).label;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-fg-muted">Each category maps to one ledger head under Expenses. Monthly category budgets are unavailable in this edition.</span>
        {isOwner && <Button className="ml-auto" onClick={() => setModal({ open: true, category: null })}>+ New category</Button>}
      </div>
      {error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{error}</div>}
      <div className="grid gap-3 xl:grid-cols-2">
        <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm" data-testid="expense-categories">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-sm">
              <thead>
                <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                  <th>Category</th><th>Ledger head</th><th className="!text-right">Budget / mo</th><th className="!text-right">{month} actual</th><th>Used</th><th>Repeats</th><th />
                </tr>
              </thead>
              <tbody>
                {loading && !categories.length ? (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
                ) : !categories.length ? (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-fg-muted">No categories yet.</td></tr>
                ) : categories.map((cat) => (
                  <tr key={cat.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2.5">
                    <td>
                      <span className="font-semibold">{cat.name}</span>
                      {cat.isActive === false && <Badge tone="muted" className="ml-1.5">Archived</Badge>}
                      {cat.isActive !== false && cat.usable === false && <Badge tone="muted" className="ml-1.5" title="Its account is not approved for expense entry, so it is not offered when recording an expense. The owner or accountant can approve the account in Settings › Accounting.">Not in entry: account needs approval</Badge>}
                    </td>
                    <td className="text-caption text-fg-subtle">{headName(cat)}</td>
                    <td className="text-right text-fg-subtle">—</td>
                    <td className="text-right font-mono tabular-nums">{money(actual.get(cat.id) ?? 0)}</td>
                    <td className="text-caption text-fg-subtle">Unavailable</td>
                    <td className="text-caption">{repeats(cat.id)}</td>
                    <td className="whitespace-nowrap text-right">
                      {isOwner && (
                        <>
                          {cat.isSystem ? <Button size="sm" variant="ghost" onClick={async()=>{try{await expensesApi.updateCategory(cat.id,{hidden:!cat.hidden} as any);load()}catch(e:any){setError(e?.response?.data?.error||e.message)}}}>{cat.hidden?"Show in entry":"Hide from entry"}</Button> : <><Button size="sm" variant="ghost" onClick={() => setModal({ open: true, category: cat })}>Edit</Button>{' '}
                          <Button size="sm" variant="ghost" onClick={() => void archive(cat)}>{cat.isActive === false ? 'Restore' : 'Archive'}</Button></>}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-border px-3.5 py-2">
            <Unavailable owner="WP-16">Not available yet: monthly budgets per category (budget, used meter, over-budget warnings)</Unavailable>
          </div>
        </section>
        <Card title="Expenses by category" subtitle={`${month} · budget track once budgets are available`}>
          <CategoryBars rows={bars} />
          <div className="mt-3 border-t border-border pt-3">
            <h4 className="text-ui font-semibold text-fg">Last 6 months</h4>
            <MonthColumns data={trend} />
          </div>
        </Card>
      </div>
      <ExpenseCategoryModal
        open={modal.open}
        category={modal.category}
        heads={heads}
        onClose={() => setModal({ open: false, category: null })}
        onSaved={(name) => {
          showAppToast(modal.category ? `Category “${name}” saved` : `Category “${name}” created`, 'success');
          setModal({ open: false, category: null });
          load();
        }}
      />
    </div>
  );
}
