/** Overview: sales, stock bought, expenses, profit; where the money is; the month in and out; expenses by category. */
import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../../../context/AuthContext';
import { roleHasReportPermission } from '../../../../lib/reportPermissions';
import Button from '../../../ui/Button';
import Card from '../../../ui/Card';
import Meter from '../../../ui/Meter';
import { amt, LoadBody, LoadedTile, money, MoneyTable, NotYet } from './kit';
import {
  loadExpenseFigures,
  loadProfitFigures,
  loadCogs,
  loadPurchases,
  loadSales,
  loadTenders,
  loadWhereMoney,
  tenderGroup,
  useLoad,
} from './moneyData';
import type { MonthRange } from './month';

export default function OverviewTab({ range, onSeeExpenses }: { range: MonthRange; onSeeExpenses: () => void }) {
  const k = range.key;
  const {user}=useAuth();
  const reportQuery='?preset=custom&from='+range.fromYmd+'&to='+range.toYmd;
  const linkTile=(path:string,card:React.ReactNode)=>roleHasReportPermission(user?.role,'reports.financial')
    ? <Link className="block hover:underline" to={'/dashboard/reports/'+path+reportQuery}>{card}</Link>:card;
  const sales = useLoad(() => loadSales(range), k);
  const purchases = useLoad(() => loadPurchases(range), k);
  const expenses = useLoad(() => loadExpenseFigures(range), k);
  const gross = useLoad(() => loadProfitFigures(range), k);
  const cogs = useLoad(() => loadCogs(range), k);
  const where = useLoad(() => loadWhereMoney(), 'now');
  const tenders = useLoad(() => loadTenders(range), k);

  const profit = {
    ...gross,
    // uat.32: sales − cost of goods sold − stock losses − expenses (the Profit & Loss report's net profit for the month)
    data: gross.data != null && expenses.data != null ? gross.data.gross - gross.data.stockLosses - expenses.data.total : null,
    loading: gross.loading || expenses.loading,
    error: gross.error || expenses.error,
  };

  const topCats = (expenses.data?.byCategory ?? []).slice(0, 4);
  const maxCat = Math.max(1, ...topCats.map((c) => c.total));

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {linkTile('sales/payment-method-summary',<LoadedTile
          label="Sales"
          load={sales}
          value={(d) => money(d.sales)}
          hint={(d) => `${d.receipts.toLocaleString()} receipts · returns ${amt(-d.returns)}`}
        />)}
        <LoadedTile
          label="Stock bought"
          load={purchases}
          value={(d) => money(d.bought)}
          hint={(d) => `${d.monthBills.length} supplier bill${d.monthBills.length === 1 ? '' : 's'} · ${money(d.monthBills.reduce((s, b) => s + b.due, 0))} still due`}
        />
        <LoadedTile
          label="Expenses"
          load={expenses}
          value={(d) => money(d.total)}
          hint={(d) =>
            d.byCategory
              .slice(0, 3)
              .map((c) => `${c.name.toLowerCase()} ${amt(c.total)}`)
              .join(' · ') || 'none this month'
          }
        />
        {linkTile('financial/cost-of-goods-sold',<LoadedTile label="Cost of goods sold" load={cogs} value={money} hint={()=> 'Net of corrections and returns'} />)}
        {linkTile('financial/profit-loss',<LoadedTile label="Profit this month" load={profit} tone="ok" value={(d) => money(d)} hint={() => 'sales − cost of goods sold − stock losses − expenses'} />)}
      </div>

      {roleHasReportPermission(user?.role,'reports.financial')&&<nav className="flex flex-wrap gap-4 text-sm text-brand underline" aria-label="Month details">
        <Link to={'/dashboard/reports/financial/cost-of-goods-sold'+reportQuery}>Cost details</Link>
        <Link to={'/dashboard/reports/financial/profit-loss'+reportQuery}>Monthly profit and loss</Link>
        <Link to={'/dashboard/reports/sales/payment-method-summary'+reportQuery}>Tender details</Link>
      </nav>}
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <Card title="Where the money is" padding="none">
          <LoadBody load={where}>
            {(d) => (
              <MoneyTable
                caption="Where the money is"
                rows={[
                  ...d.accounts.map((a) => ({ label: a.name, value: amt(a.amount) })),
                  {
                    label: 'Customers owe you (khata)',
                    value: d.customersOwe == null ? <NotYet>khata balances</NotYet> : amt(d.customersOwe),
                    tone: 'muted' as const,
                  },
                  {
                    label: 'You owe suppliers',
                    value: purchases.data ? amt(-purchases.data.stillToPay) : '—',
                    tone: 'bad' as const,
                  },
                ]}
              />
            )}
          </LoadBody>
        </Card>

        <Card title="This month in and out" padding="none">
          <LoadBody load={tenders}>
            {(t) => {
              const cash = t.details.filter(x=>tenderGroup(x.method)==='cash').reduce((s,x)=>s+x.retained,0);
              const movements=sales.data?.movements;
              return (
                <MoneyTable
                  caption="This month in and out"
                  rows={[
                    { label: <><b>In</b> · cash sales</>, value: amt(cash) },
                    ...t.details.filter(x=>tenderGroup(x.method)!=='cash' && x.retained!==0)
                      .map(x=>({label:'In · '+x.method,value:amt(x.retained)})),
                    {label:'Hybrid COD invoiced · excludes handovers',value:amt(t.total.cod)},
                    {label:'Khata credit issued',value:amt(t.total.credit)},
                    ...(t.total.unallocated?[{label:'Unallocated · review receipts',value:amt(t.total.unallocated)}]:[]),
                    {label:'Refunds · return date',value:amt(-t.total.refunds)},
                    ...(movements?[
                      {label:'Cash Received from Riders',value:amt(movements.handovers)},
                      {label:'Rider cash outstanding · now',value:amt(movements.riderHeld)},
                      {label:'Khata payments · identified cash sources',value:amt(movements.khata)}
                    ]:[{ label: 'In · khata payments received', value: <NotYet>khata payments by month</NotYet> }]),
                    { label: <><b>Out</b> · paid to suppliers</>, value: purchases.data ? amt(-purchases.data.paid) : '—', tone: 'bad' },
                    { label: 'Out · expenses', value: expenses.data ? amt(-expenses.data.total) : '—', tone: 'bad' },
                    { label: 'Out · owner drawings', value: movements?amt(-movements.drawings):<NotYet>owner drawings</NotYet> },
                    { label: <b>{movements?'Net change · cash on hand ledger':'Net change'}</b>, value: movements?amt(movements.net):<NotYet>needs khata payments and owner drawings</NotYet> },
                  ]}
                />
              );
            }}
          </LoadBody>
          <p className="border-t border-border px-4 py-2 text-caption text-fg-subtle">Sales in are receipt totals before returns.</p>
        </Card>
      </div>

      <Card
        title="Expenses by category"
        actions={
          <Button size="sm" variant="ghost" onClick={onSeeExpenses}>
            See all
          </Button>
        }
      >
        <LoadBody load={expenses}>
          {() =>
            topCats.length === 0 ? (
              <p className="text-sm text-fg-muted">No expenses this month.</p>
            ) : (
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                {topCats.map((c) => (
                  <div key={c.id ?? c.name}>
                    <div className="text-xs text-fg-muted">{c.name}</div>
                    <div className="num text-lg font-semibold text-fg">{amt(c.total)}</div>
                    <Meter className="mt-1" label={`${c.name} share`} value={c.total} max={maxCat} tone="brand" />
                  </div>
                ))}
              </div>
            )
          }
        </LoadBody>
      </Card>
    </div>
  );
}
