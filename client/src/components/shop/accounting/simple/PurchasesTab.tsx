import AccountingRegister from './AccountingRegister'
/** Purchases: stock bought, paid to suppliers, still to pay; the month's supplier bills; links to Purchases. */
import React from 'react';
import { useNavigate } from 'react-router-dom';
import Badge from '../../../ui/Badge';
import Button from '../../../ui/Button';
import Card from '../../../ui/Card';
import { amt, LoadBody, LoadedTile, money } from './kit';
import { loadPurchases, useLoad } from './moneyData';
import { dayLabel, ymdOf, type MonthRange } from './month';

export default function PurchasesTab({ range }: { range: MonthRange }) {
  const navigate = useNavigate();
  const purchases = useLoad(() => loadPurchases(range), range.key);
  const openPurchases = () => navigate('/procurement');

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <LoadedTile
          label="Stock bought this month"
          load={purchases}
          value={(d) => money(d.bought)}
          hint={(d) => `${d.monthBills.length} bills · ${d.suppliers} suppliers`}
        />
        <LoadedTile
          label="Paid to suppliers"
          load={purchases}
          value={(d) => money(d.paid)}
          hint={(d) => d.paidByMethod.map((m) => `${m.method.toLowerCase()} ${amt(m.amount)}`).join(' · ') || 'no payments this month'}
        />
        <LoadedTile
          label="Still to pay"
          load={purchases}
          tone="warn"
          value={(d) => money(d.stillToPay)}
          hint={(d) => `${d.openBills} bills${d.nextDue ? ` · next due ${dayLabel(ymdOf(d.nextDue))}` : ''}`}
        />
      </div>

      <Card
        title="Supplier bills"
        padding="none"
        actions={
          <>
            <Button size="sm" variant="secondary" onClick={openPurchases}>
              Open Purchases
            </Button>
            <Button size="sm" onClick={openPurchases} title="Supplier payments are recorded in Purchases">
              Pay supplier
            </Button>
          </>
        }
      >
        <LoadBody load={purchases}>
          {(d) =>
            d.monthBills.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-fg-muted">No supplier bills this month.</p>
            ) : (
              <AccountingRegister period={range.key} name="Supplier bills" rows={d.monthBills}
                headers={['Bill','Date','Supplier','Amount','Paid','Status']} totalColumns={[3,4]}
                fields={b=>[b.number,ymdOf(b.date),b.supplier,b.amount,b.paid,b.due>0.005?(b.paid>0.005?'part paid':'due'):'paid']}
                renderCells={b=><>
                <td className="px-4 py-2 font-semibold text-fg">{b.number}</td>
                <td className="whitespace-nowrap px-4 py-2 text-fg">{dayLabel(ymdOf(b.date))}</td>
                <td className="px-4 py-2 text-fg">{b.supplier}</td>
                <td className="num px-4 py-2 text-right text-fg">{amt(b.amount)}</td>
                <td className="num px-4 py-2 text-right text-fg">{amt(b.paid)}</td>
                <td className="px-4 py-2">
                  {b.due > 0.005 ? <Badge tone="warn">{b.paid > 0.005 ? 'part paid' : 'due'}</Badge> : <Badge tone="ok">paid</Badge>}
                </td>
                </>}/>
            )
          }
        </LoadBody>
      </Card>
    </div>
  );
}
