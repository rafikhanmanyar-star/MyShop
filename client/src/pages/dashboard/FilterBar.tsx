/**
 * One filter row scopes the widgets (prototype `filt`): period chips; store in Cloud; counter in
 * Network/Cloud (shown, not yet usable: the report endpoints take no counter filter).
 */
import React from 'react';
import { Link } from 'react-router-dom';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Chip from '../../components/ui/Chip';
import Select from '../../components/ui/Select';
import { Unavailable } from './Unavailable';
import { PERIODS, type PeriodId } from './periods';
import { IS_STANDALONE } from '../../config/edition';

export interface FilterBarProps {
  period: PeriodId;
  onPeriod: (p: PeriodId) => void;
  stores: { id: string; name: string }[] | null;
  branchId: string | null;
  onBranch: (id: string | null) => void;
  showCounter: boolean;
  updatedAt: Date | null;
  cachedAt: string | null;
}

export default function FilterBar({ period, onPeriod, stores, branchId, onBranch, showCounter, updatedAt, cachedAt }: FilterBarProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Period">
            {PERIODS.map((p) => (
              <Chip key={p.id} selected={period === p.id} onToggle={() => onPeriod(p.id)}>
                {p.label}
              </Chip>
            ))}
          </div>
          {stores && (
            <Select aria-label="Store" className="!w-44 !py-1.5 text-sm" value={branchId ?? ''} onChange={(e) => onBranch(e.target.value || null)}>
              <option value="">All stores ({stores.length})</option>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </Select>
          )}
          {showCounter && (
            <span className="inline-flex items-center gap-2">
              <Select aria-label="Counter" className="!w-36 !py-1.5 text-sm" disabled value="">
                <option value="">All counters</option>
              </Select>
              <Unavailable owner="WP-18">Not available yet: filter by counter</Unavailable>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-subtle">
          {updatedAt && (
            <span>
              Updated {updatedAt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} · <Badge tone="ok">live</Badge>
            </span>
          )}
          <Link to="/accounting/reports/daily" className="rounded-sm px-2 py-1 font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg">Daily report</Link>
          <Link to="/dashboard/reports?cat=executive&view=yearly" className="rounded-sm px-2 py-1 font-semibold text-fg-muted hover:bg-surface-3 hover:text-fg">Year to date</Link>
          <span className="inline-flex items-center gap-1.5">
            <Button variant="ghost" size="sm" disabled title="Hide or reorder widgets">Customise</Button>
            <Unavailable owner="WP-18">Not available yet: hide or reorder widgets</Unavailable>
          </span>
        </div>
      </div>
      {cachedAt && (
        <div role="status" className="rounded-md border border-border bg-warning-soft px-3 py-2 text-sm text-warning">
          {IS_STANDALONE ? "Can't reach the MyShop service — showing saved figures from " : 'Offline — showing saved figures from '}
          {new Date(cachedAt).toLocaleString()}.
        </div>
      )}
    </div>
  );
}
