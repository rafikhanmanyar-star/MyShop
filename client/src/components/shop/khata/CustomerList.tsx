import React, { useEffect, useRef } from 'react';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import Badge from '../../ui/Badge';
import { formatMoney, isOverdue, PAID_EPS, shortDate, type CustomerRow, type ListFilter, type ListSort } from './khataModel';

const FILTERS: Array<[ListFilter, string]> = [['all', 'All'], ['balance', 'With balance'], ['overdue', 'Overdue'], ['limit', 'Over limit'], ['paid', 'Paid up']];
const SORTS: Array<[ListSort, string]> = [['balance', 'Balance (high first)'], ['oldest', 'Oldest due'], ['name', 'Name'], ['activity', 'Last activity']];
const MAX_SHOWN = 300;

export interface CustomerListProps {
  rows: CustomerRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  q: string;
  onQ: (q: string) => void;
  filter: ListFilter;
  onFilter: (f: ListFilter) => void;
  sort: ListSort;
  onSort: (s: ListSort) => void;
  onNew: () => void;
  searchRef: React.RefObject<HTMLInputElement>;
}

/** Left side of the split view: search (/), filter chips, sort, and the customers with their balance. ↑/↓ move. */
export default function CustomerList({ rows, selectedId, onSelect, q, onQ, filter, onFilter, sort, onSort, onNew, searchRef }: CustomerListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const shown = rows.slice(0, MAX_SHOWN);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedId]);

  const move = (delta: number) => {
    if (!shown.length) return;
    const i = shown.findIndex((r) => r.id === selectedId);
    const next = shown[Math.min(shown.length - 1, Math.max(0, (i < 0 ? (delta > 0 ? -1 : 0) : i) + delta))];
    if (next) onSelect(next.id);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      move(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter' && e.currentTarget === searchRef.current && shown[0] && !selectedId) {
      onSelect(shown[0].id);
    }
  };

  return (
    <aside className="flex min-h-[320px] w-full shrink-0 flex-col border-border bg-surface-1 lg:w-[340px] lg:border-r" data-testid="khata-customer-list">
      <div className="flex flex-col gap-2.5 border-b border-border p-3">
        <div className="flex items-center gap-2">
          <input
            ref={searchRef}
            className="input h-9 min-w-0 flex-1"
            type="search"
            placeholder="Search name or phone…  ( / )"
            aria-label="Search customers"
            value={q}
            onChange={(e) => onQ(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <Button size="sm" onClick={onNew}>+ New</Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map(([k, l]) =>
            k === 'limit' ? (
              <span key={k} data-owner="WP-09" title="Not available yet: credit limits are not stored for customers.">
                <Chip disabled className="cursor-not-allowed opacity-50">{l}</Chip>
              </span>
            ) : (
              <Chip key={k} selected={filter === k} onToggle={() => onFilter(k)}>{l}</Chip>
            )
          )}
        </div>
        <label className="flex items-center gap-2 text-caption text-fg-muted">
          Sort
          <select className="input h-8 flex-1 py-0 text-xs" value={sort} onChange={(e) => onSort(e.target.value as ListSort)} aria-label="Sort customers">
            {SORTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
      </div>
      <div ref={listRef} role="listbox" aria-label="Customers" tabIndex={0} onKeyDown={onKeyDown} className="min-h-0 flex-1 overflow-y-auto outline-none lg:max-h-[calc(100dvh-19rem)]">
        {shown.length === 0 ? (
          <p className="p-6 text-center text-sm text-fg-muted">No customers match.</p>
        ) : (
          shown.map((r) => {
            const on = r.id === selectedId;
            const overdue = isOverdue(r);
            return (
              <div
                key={r.id}
                role="option"
                aria-selected={on}
                onClick={() => onSelect(r.id)}
                className={`flex cursor-pointer items-center justify-between gap-3 border-b border-border px-3.5 py-2.5 ${on ? 'bg-brand-soft' : 'hover:bg-surface-2'}`}
              >
                <div className="min-w-0">
                  <div className={`truncate text-sm font-semibold ${on ? 'text-brand-soft-fg' : 'text-fg'}`}>{r.name}</div>
                  <div className="truncate text-caption text-fg-subtle">{r.phone || 'No phone'}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className={`num text-sm font-semibold ${r.balance > PAID_EPS ? 'text-fg' : 'text-fg-subtle'}`}>{formatMoney(r.balance)}</div>
                  <div className="text-caption text-fg-subtle">
                    {overdue ? <Badge tone="bad">{r.oldestOpenDays} d</Badge> : r.lastActivity ? shortDate(r.lastActivity) : '—'}
                  </div>
                </div>
              </div>
            );
          })
        )}
        {rows.length > MAX_SHOWN && <p className="p-3 text-center text-caption text-fg-subtle">Showing the first {MAX_SHOWN} of {rows.length}. Search to narrow.</p>}
      </div>
    </aside>
  );
}
