/**
 * Shared report filter bar (prototype reportDetail): period chips, store (Cloud), counter and cashier (Network and
 * Cloud), Run, and the report's own Excel / PDF / Print buttons on the right. Simple shows period only.
 * Workspaces that read more filters (the executive dashboard) also get "More filters" with saved presets.
 */
import React, { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import Button from '../ui/Button';
import Chip from '../ui/Chip';
import { defaultReportFilters } from '../../types/reports';
import type { DatePreset, ReportFilterState } from '../../types/reports';
import { computePresetRange } from '../../utils/reportDateRange';
import ReportMoreFilters, { type ReportMoreFiltersProps } from './ReportMoreFilters';

const PRESETS: { id: DatePreset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'this_week', label: 'This week' },
  { id: 'this_month', label: 'This month' },
  { id: 'custom', label: 'Custom…' },
];

export interface ReportFilterBarProps extends Omit<ReportMoreFiltersProps, 'filters' | 'setFilters' | 'commitFiltersToUrl'> {
  filters: ReportFilterState;
  setFilters: React.Dispatch<React.SetStateAction<ReportFilterState>>;
  commitFiltersToUrl: (full: ReportFilterState) => void;
  branches: { id: string; name: string }[];
  users: { id: string; name: string }[];
  /** Store filter (Cloud: several stores). */
  showStore: boolean;
  /** Counter and cashier filters (Network and Cloud). */
  showCounterFilters: boolean;
  /** This report reads the cashier filter (otherwise it is shown unavailable). */
  cashierSupported: boolean;
  /** Offer "More filters" (only for reports that read them). */
  moreFilters: boolean;
  /** Excel / PDF / Print buttons for this report. */
  exports?: React.ReactNode;
}

const Field: React.FC<{ label: string; htmlFor?: string; children: React.ReactNode; owner?: string; note?: string }> = ({ label, htmlFor, children, owner, note }) => (
  <div className="flex flex-col gap-1" data-owner={owner}>
    <label htmlFor={htmlFor} className="text-caption font-medium text-fg-muted">
      {label}
    </label>
    {children}
    {note && <span className="text-caption text-fg-subtle">{note}</span>}
  </div>
);

const selectCls = 'input input-text h-9 rounded-lg px-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-60';

export default function ReportFilterBar(props: ReportFilterBarProps) {
  const { filters, setFilters, commitFiltersToUrl, branches, users, showStore, showCounterFilters, cashierSupported, moreFilters, exports } = props;
  const [moreOpen, setMoreOpen] = useState(false);

  const run = (next: ReportFilterState = filters) => {
    let full = { ...next };
    if (full.datePreset !== 'custom') {
      const r = computePresetRange(full.datePreset, full.dateFrom, full.dateTo);
      full = { ...full, dateFrom: r.from, dateTo: r.to };
    }
    commitFiltersToUrl(full);
  };

  const pickPreset = (p: DatePreset) => {
    if (p === 'custom') {
      const r = computePresetRange(filters.datePreset, filters.dateFrom, filters.dateTo);
      setFilters((prev) => ({ ...prev, datePreset: 'custom', dateFrom: prev.dateFrom || r.from, dateTo: prev.dateTo || r.to }));
      return;
    }
    run({ ...filters, datePreset: p });
  };

  return (
    <div className="rounded-xl border border-border bg-surface-1 px-4 py-3" role="group" aria-label="Report filters">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <Field label="Period">
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <Chip key={p.id} selected={filters.datePreset === p.id} onToggle={() => pickPreset(p.id)}>
                {p.label}
              </Chip>
            ))}
          </div>
        </Field>
        {filters.datePreset === 'custom' && (
          <>
            <Field label="From" htmlFor="report-from">
              <input id="report-from" type="date" className={selectCls} value={filters.dateFrom} onChange={(e) => setFilters((prev) => ({ ...prev, dateFrom: e.target.value }))} />
            </Field>
            <Field label="To" htmlFor="report-to">
              <input id="report-to" type="date" className={selectCls} value={filters.dateTo} onChange={(e) => setFilters((prev) => ({ ...prev, dateTo: e.target.value }))} />
            </Field>
          </>
        )}
        {showStore && (
          <Field label="Store" htmlFor="report-store">
            <select id="report-store" className={`${selectCls} w-44`} value={filters.branchId} onChange={(e) => setFilters((prev) => ({ ...prev, branchId: e.target.value }))}>
              <option value="">All stores</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {showCounterFilters && (
          <>
            <Field label="Counter" htmlFor="report-counter" owner="WP-19" note="Not available yet: filter by counter">
              <select id="report-counter" className={`${selectCls} w-36`} disabled value="">
                <option value="">All counters</option>
              </select>
            </Field>
            <Field
              label="Cashier"
              htmlFor="report-cashier"
              owner={cashierSupported ? undefined : 'WP-19'}
              note={cashierSupported ? undefined : 'Not available yet for this report'}
            >
              <select
                id="report-cashier"
                className={`${selectCls} w-40`}
                disabled={!cashierSupported}
                value={cashierSupported ? filters.userId : ''}
                onChange={(e) => setFilters((prev) => ({ ...prev, userId: e.target.value }))}
              >
                <option value="">All cashiers</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </Field>
          </>
        )}
        {moreFilters && (
          <Button type="button" variant="ghost" size="sm" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
            <SlidersHorizontal className="size-4" aria-hidden />
            More filters
          </Button>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button type="button" variant="primary" size="sm" onClick={() => run()}>
            Run
          </Button>
          {moreFilters && <Button type="button" variant="ghost" size="sm" onClick={()=>run(defaultReportFilters())}>Reset filters</Button>}
          {exports}
        </div>
      </div>
      {moreFilters && moreOpen && (
        <ReportMoreFilters
          filters={filters}
          setFilters={setFilters}
          commitFiltersToUrl={commitFiltersToUrl}
          setSearchDebounced={props.setSearchDebounced}
          warehouses={props.warehouses}
          brands={props.brands}
          onSavePreset={props.onSavePreset}
          onLoadPresets={props.onLoadPresets}
          onApplyPreset={props.onApplyPreset}
        />
      )}
    </div>
  );
}
