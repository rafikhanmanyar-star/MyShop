import AccountingRegister from './AccountingRegister'
import {reportsApi} from '../../../../services/reportsApi';
import {completeReport} from '../../../../../../server/shared/completeReport';
import {IS_STANDALONE} from '../../../../config/edition';
/** Sales: sales, cost of goods sold, gross profit; by tender; by day. */
import React from 'react';
import Card from '../../../ui/Card';
import { amt, LoadBody, LoadedTile, money, MoneyTable } from './kit';
import { loadByDay, loadCogs, loadGrossProfit, loadSales, loadTenders, tenderName, useLoad } from './moneyData';
import { dayLabel, type MonthRange } from './month';

function DailyProfit({day,open,toggle}:{day:string;open:boolean;toggle:()=>void}){
  const profit=useLoad(async()=>{
    const result=await reportsApi.reportData({category:'sales',slug:'receipt-register',from:day,to:day,limit:1})
    return result.grossProfit
  },day)
  return <button className="text-brand underline num" aria-expanded={open} title="Gross profit and receipts" onClick={toggle}>
    {typeof profit.data==='number'?amt(profit.data):profit.loading?'…':'View receipts'}
  </button>
}
function DayReceipts({day}:{day:string}){
  const rows=useLoad(()=>completeReport('receipt-register',500,offset=>reportsApi.reportData({
    category:'sales',slug:'receipt-register',from:day,to:day,limit:500,offset
  })),day);
  return <LoadBody load={rows}>{data=><div className="p-3">
    {data.notes?.map((note,i)=><p key={i}>{note}</p>)}
    <AccountingRegister name="Daily receipts" period={day} rows={data.rows} fields={row=>row} headers={data.columns}/>
  </div>}</LoadBody>;
}

export default function SalesTab({ range }: { range: MonthRange }) {
  const k = range.key;
  const [opened,setOpened]=React.useState('');
  const sales = useLoad(() => loadSales(range), k);
  const cogs = useLoad(() => loadCogs(range), k);
  const gross = useLoad(() => loadGrossProfit(range), k);
  const tenders = useLoad(() => loadTenders(range), k);
  const days = useLoad(() => loadByDay(range), k);

  const margin = sales.data && sales.data.sales > 0 && gross.data != null ? (gross.data / sales.data.sales) * 100 : null;

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <LoadedTile label="Sales" load={sales} value={(d) => money(d.sales)} hint={(d) => `${d.receipts.toLocaleString()} receipts`} />
        <LoadedTile label="Cost of goods sold" load={cogs} value={(d) => money(d)} hint={() => 'from item cost at time of sale'} />
        <LoadedTile
          label="Gross profit"
          load={gross}
          tone="ok"
          value={(d) => money(d)}
          hint={() => (margin == null ? 'after returns' : `${margin.toFixed(1)} % margin`)}
        />
      </div>

      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <Card title="By tender" padding="none">
          <LoadBody load={tenders}>
            {(t) =>
              t.details.length === 0 ? (
                <p className="px-4 py-3 text-sm text-fg-muted">No sales this month.</p>
              ) : (
                <MoneyTable
                  caption="Sales by tender"
                  rows={[
                    ...t.details.map(x=>({label:tenderName(x.method), value:amt(x.retained+x.credit+x.cod+x.unallocated)})),
                    ...t.details.filter(x=>x.refunds!==0).map(x=>({label:'Refunds · '+tenderName(x.method),value:amt(-x.refunds),tone:'bad' as const})),
                    {label:'Distinct receipts',value:t.total.receipts.toLocaleString()},
                  ]}
                />
              )
            }
          </LoadBody>
        </Card>

        <Card title="By day" padding="none">
          <LoadBody load={days}>
            {(rows) =>
              rows.length === 0 ? (
                <p className="px-4 py-3 text-sm text-fg-muted">No sales this month.</p>
              ) : (
                <div className="max-h-[420px] overflow-y-auto">
                  <table className="w-full text-sm" aria-label="Sales by day">
                    <thead className="sticky top-0 bg-surface-2 text-xs text-fg-muted">
                      <tr>
                        <th className="px-4 py-2 text-left font-medium">Day</th>
                        <th className="px-4 py-2 text-right font-medium">Receipts</th>
                        <th className="px-4 py-2 text-right font-medium">Sales</th>
                        <th className="px-4 py-2 text-right font-medium">Gross profit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <React.Fragment key={r.day}><tr className="border-b border-border last:border-0">
                          <td className="px-4 py-2 text-fg">{dayLabel(r.day)}</td>
                          <td className="num px-4 py-2 text-right text-fg">{r.receipts.toLocaleString()}</td>
                          <td className="num px-4 py-2 text-right text-fg">{amt(r.sales)}</td>
                          <td className="px-4 py-2 text-right">
                            {IS_STANDALONE?<DailyProfit day={r.day} open={opened===r.day} toggle={()=>setOpened(opened===r.day?'':r.day)}/>:'—'}
                          </td>
                        </tr>
                        {IS_STANDALONE&&opened===r.day&&<tr><td colSpan={4}><DayReceipts day={r.day}/></td></tr>}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </LoadBody>

        </Card>
      </div>
    </div>
  );
}
