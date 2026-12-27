import React, { useState, useEffect, useCallback } from 'react';
import { canReachServer } from '../../../config/connectivity';
import { procurementApi, shopApi } from '../../../services/shopApi';
import { getProcurementCache, setProcurementCache } from '../../../services/procurementSyncService';
import { getTenantId } from '../../../services/posOfflineDb';
import {useShopDay} from '../../../hooks/useShopDay';
import APAgingReport from './APAgingReport';
import InventoryValuationReport, {stockStatusLabel} from './InventoryValuationReport';
import SupplierLedgerReport from './SupplierLedgerReport';

type ReportTab = 'ledger' | 'ap-aging' | 'inventory';

export type ProcurementReportsProps = {
  /** Opens the new purchase bill flow (Procurement → Purchase Bills). */
  onNewBill?: () => void;
  onSuppliers?:()=>void;
};

export default function ProcurementReports({ onNewBill,onSuppliers }: ProcurementReportsProps) {
  const [tab, setTab] = useState<ReportTab>('ledger');
  const [vendors, setVendors] = useState<any[]>([]);
  const [supplierFilter, setSupplierFilter] = useState('');
  const [ledger, setLedger] = useState<any>(null);
  const [apAging, setApAging] = useState<any>(null);
  const [inventoryVal, setInventoryVal] = useState<any>(null);
  const {day:calendarDay} = useShopDay(apAging?.timeZone);
  const rollover = tab === 'ap-aging' ? calendarDay : '';
  const [loading, setLoading] = useState(false);
  const denied = React.useRef(new Set<ReportTab>());
  const [message,setMessage] = useState('');
  const [inventoryRefreshKey, setInventoryRefreshKey] = useState(0);

  useEffect(() => {
    shopApi.getVendors().then((v) => setVendors(Array.isArray(v) ? v : [])).catch(()=>setVendors([]));
  }, []);

  useEffect(() => {
    let current = true;
    const tenant = getTenantId();
    const key = tab === 'ledger' ? 'supplierLedger' : tab === 'inventory' ? 'inventoryValuation' : 'apAging';
    const subKey = tab === 'ledger' ? 'ledger_'+(supplierFilter || 'all') : 'report_'+key;
    const show = tab === 'ledger' ? setLedger : tab === 'inventory' ? setInventoryVal : setApAging;
    setMessage('');
    show(null);
    setLoading(true);
    const read = async () => {
      try {
        if (!canReachServer()) throw new Error('Offline');
        const data = await (tab === 'ledger' ? procurementApi.getSupplierLedger(supplierFilter || undefined)
          : tab === 'inventory' ? procurementApi.reports.inventoryValuation() : procurementApi.reports.apAging());
        if (!current || getTenantId() !== tenant) return;
        if (!data) throw new Error('No report');
        denied.current.delete(tab);
        show(data);
        if (tenant) void setProcurementCache(tenant, {[key]:data}, subKey).catch(()=>{});
      } catch (e:any) {
        if (!current) return;
        if (e?.status === 403 || e?.status === 401 || denied.current.has(tab)) {
          denied.current.add(tab);
          setMessage('Report access denied.');
          return;
        }
        const cached = tenant ? await getProcurementCache(tenant,subKey).catch(()=>null) : null;
        const shared = tenant && tab !== 'ledger' ? await getProcurementCache(tenant).catch(()=>null) : null;
        if (!current || getTenantId() !== tenant) return;
        const record = [cached, shared].filter(x=>x?.data?.[key]!=null)
          .sort((a,b)=>String(b?.cachedAt).localeCompare(String(a?.cachedAt)))[0];
        if (record) {
          show(record.data[key]);
          setMessage('Saved report from '+record.cachedAt+'. Current data unavailable.');
        } else setMessage('Could not load current report.');
      } finally {
        if (current) setLoading(false);
      }
    };
    void read();
    return ()=>{current=false};
  }, [tab, supplierFilter, inventoryRefreshKey, rollover]);

  const refetchInventoryValuation = useCallback(() => {
    setInventoryRefreshKey((k) => k + 1);
  }, []);

  const exportInventoryCsv = useCallback((items:any[]) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const escape = (s: string) => `"${String(/^\s*[=+@-]/.test(s)?"'"+s:s).replace(/"/g, '""')}"`;
    const lines: string[] = [
      ['Product name', 'SKU', 'Quantity', 'Unit cost', 'Total value', 'Stock status'].join(','),
    ];
    for (const r of items as any[]) {
      const status = stockStatusLabel(r).label;
      const q = r.quantity_on_hand ?? '';
      lines.push(
        [
          escape(String(r.name ?? '')),
          escape(String(r.sku ?? '')),
          String(q),
          String(Number(r.unit_cost) || 0),
          String(Number(r.total_value) || 0),
          escape(status),
        ].join(',')
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `inventory-valuation-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, []);

  const exportApAgingCsv = useCallback(() => {
    if (!apAging?.rows?.length) return;
    const now = new Date(apAging.asOf || calendarDay);
    const escape = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
    const lines: string[] = [
      ['Supplier', 'Invoice', 'Due date', 'Days overdue', 'Amount', 'Aging bucket'].join(','),
    ];
    for (const r of apAging.rows as any[]) {
      const rawDue = r.due_date;
      const due = rawDue ? new Date(rawDue) : null;
      let days = 0;
      if (due && !Number.isNaN(due.getTime())) {
        days = Math.floor((now.getTime() - due.getTime()) / (24 * 60 * 60 * 1000));
      }
      const d = Math.max(0, r.days_overdue??days);
      let bucket = 'CURRENT';
      if (d <= 0) bucket = 'CURRENT';
      else if (d <= 30) bucket = '1-30 DAYS';
      else if (d <= 60) bucket = '31-60 DAYS';
      else bucket = '61+ DAYS';
      const inv = `#${r.bill_number || ''}`;
      const dueStr = rawDue ? String(rawDue).slice(0,10) : 'Due date not set';
      if(!rawDue)bucket='Undated';
      lines.push(
        [
          escape(String(r.supplier_name || '')),
          escape(inv),
          escape(dueStr),
          rawDue?String(d):'',
          String(Number(r.balance_due) || 0),
          escape(bucket),
        ].join(',')
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ap-aging-${apAging.asOf || calendarDay}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [apAging,calendarDay]);

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-slate-200/80 bg-white px-4 py-3 shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <nav className="flex min-w-0 flex-wrap gap-6 border-b border-slate-200 lg:border-0 lg:pb-0 dark:border-slate-700" aria-label="Report sections">
            {(['ledger', 'ap-aging', 'inventory'] as ReportTab[]).map((t) => {
              const label =
                t === 'ledger' ? 'Supplier Ledger' : t === 'ap-aging' ? 'AP Aging' : 'Inventory Valuation';
              const active = tab === t;
              return (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTab(t)}
                  className={`relative pb-3 text-sm font-semibold transition-colors lg:pb-1 ${
                    active
                      ? 'text-[#1e3a5f] dark:text-indigo-400'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {label}
                  {active ? (
                    <span className="absolute bottom-0 left-0 right-0 h-0.5 rounded-full bg-[#1e3a5d] dark:bg-indigo-500 lg:bottom-[-2px]" />
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="flex flex-wrap items-center justify-end gap-2 lg:gap-3">
            {tab === 'ledger' && (
              <select
                aria-label="Filter supplier for ledger"
                title="Filter supplier for ledger"
                value={supplierFilter}
                onChange={(e) => setSupplierFilter(e.target.value)}
                className="input input-text min-w-[200px] rounded-xl border-slate-200 py-2 dark:border-slate-600"
              >
                <option value="">All suppliers</option>
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            )}

            {tab === 'ap-aging' && (
              <>
                <span className="text-caption text-fg-muted">Current balances · undated bills are excluded from overdue amounts</span>
                <button
                  type="button"
                  disabled={loading || !apAging?.rows?.length}
                  onClick={exportApAgingCsv}
                  className="text-sm font-semibold text-slate-700 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                >
                  Export
                </button>
                {onNewBill ? (
                  <button
                    type="button"
                    onClick={onNewBill}
                    className="rounded-xl bg-[#1e3a5f] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#152a45] dark:bg-indigo-700 dark:hover:bg-indigo-600"
                  >
                    New Bill
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      {message && <div role="alert">{message} <button type="button" className="underline" onClick={refetchInventoryValuation}>Retry</button></div>}
      {loading && (
        <div className="rounded-2xl border border-slate-200/80 bg-white p-12 text-center text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          Loading report…
        </div>
      )}

      {tab === 'ledger' && ledger && !loading && <SupplierLedgerReport key={supplierFilter} data={ledger} onSuppliers={onSuppliers} />}

      {tab === 'ap-aging' && !loading && apAging && <APAgingReport data={apAging} />}
      {tab === 'ap-aging' && !loading && !apAging && (
        <div className="rounded-2xl border border-slate-200/80 bg-white p-12 text-center text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          No AP aging data available. Check your connection or try again.
        </div>
      )}

      {tab === 'inventory' && inventoryVal && !loading && (
        <InventoryValuationReport
          data={inventoryVal}
          onExportCsv={exportInventoryCsv}
          onNewBill={onNewBill}
          onManualReconcile={refetchInventoryValuation}
        />
      )}
      {tab === 'inventory' && !loading && !inventoryVal && (
        <div className="rounded-2xl border border-slate-200/80 bg-white p-12 text-center text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900">
          No inventory valuation data available. Check your connection or try again.
        </div>
      )}
    </div>
  );
}
