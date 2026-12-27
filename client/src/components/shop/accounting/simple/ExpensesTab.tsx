import AccountingRegister from './AccountingRegister'
/** Expenses: category chips, month total and the list. Editing and corrections stay on the Expenses page. */
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../../ui/Badge';
import Card from '../../../ui/Card';
import Chip from '../../../ui/Chip';
import { amt, LoadBody, money } from './kit';
import { loadExpenseFigures, loadExpenseRows, useLoad } from './moneyData';
import { dayLabel, ymdOf, type MonthRange } from './month';

const STATUS: Record<string, string> = { reversed: 'Reversed', reversal: 'Reversal', correction: 'Corrected' };

export default function ExpensesTab({ range }: { range: MonthRange }) {
  const [cat, setCat] = useState<string | null>(null);
  const figures = useLoad(() => loadExpenseFigures(range), range.key);
  const list = useLoad(() => loadExpenseRows(range, cat), `${range.key}:${cat ?? ''}`);
  const cats = (figures.data?.byCategory ?? []).filter((c) => c.id);
  const shownTotal = cat ? cats.find((c) => c.id === cat)?.total : figures.data?.total;

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Expense category" className="flex flex-wrap gap-1.5">
          <Chip selected={cat == null} onToggle={() => setCat(null)}>
            All
          </Chip>
          {cats.map((c) => (
            <Chip key={c.id} selected={cat === c.id} onToggle={() => setCat(c.id)}>
              {c.name}
            </Chip>
          ))}
        </div>
        <span className="ml-auto text-xs text-fg-muted">
          Total <span className="num">{shownTotal == null ? '—' : money(shownTotal)}</span>
        </span>
      </div>

      <Card padding="none">
        <LoadBody load={list}>
          {(d) =>
            d.rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-fg-muted">No expenses{cat ? ' in this category' : ''} this month.</p>
            ) : (
              <AccountingRegister period={range.key} name="Expenses" rows={d.rows}
                headers={['Date','What','Category','Paid from','Amount']} totalColumns={[4]}
                fields={e=>[ymdOf(e.expense_date),[e.description||e.payee_name||e.vendor_name||'—',STATUS[e.correction_status]].filter(Boolean).join(' '),
                  e.category_name||'Uncategorised',e.payment_account_name||e.payment_method||'—',Number(e.amount)]}
                renderCells={e=><>
                <td className="whitespace-nowrap px-4 py-2 text-fg">{dayLabel(ymdOf(e.expense_date))}</td>
                <td className="px-4 py-2 text-fg">
                  {e.description || e.payee_name || e.vendor_name || '—'}
                  {STATUS[e.correction_status] && (
                    <Badge tone="muted" className="ml-2">
                      {STATUS[e.correction_status]}
                    </Badge>
                  )}
                </td>
                <td className="px-4 py-2">
                  <Badge tone={/misc/i.test(String(e.category_name)) ? 'info' : 'muted'}>{e.category_name || 'Uncategorised'}</Badge>
                </td>
                <td className="px-4 py-2 text-fg">{e.payment_account_name || e.payment_method || '—'}</td>
                <td className="num px-4 py-2 text-right text-fg">{amt(Number(e.amount))}</td>
                </>}/>
            )
          }
        </LoadBody>
      </Card>
      <p className="text-caption text-fg-subtle">
        To change or correct an expense, open it on the{' '}
        <Link to="/expenses" className="text-brand underline">
          Expenses page
        </Link>
        .
      </p>
    </div>
  );
}
