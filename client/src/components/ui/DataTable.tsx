import React, { useRef, useState } from 'react';
import EmptyState from './EmptyState';

/**
 * DataTable — sticky header, optional zebra, row hover, loading skeleton, empty state and
 * keyboard row navigation (↑/↓/Home/End move, Enter opens). Numeric columns are right-aligned
 * tabular figures. For fully custom markup keep using `Table` + `table-modern`.
 *
 *   <DataTable columns={[{ key: 'name', header: 'Name' }, { key: 'total', header: 'Total', numeric: true }]}
 *              rows={rows} rowKey={(r) => r.id} onRowOpen={(r) => open(r)} empty={<EmptyState title="No sales" />} />
 */
export interface DataTableColumn<T> {
  key: string;
  header: React.ReactNode;
  numeric?: boolean;
  width?: number | string;
  render?: (row: T) => React.ReactNode;
}

export interface DataTableProps<T> {
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  caption?: string;
  loading?: boolean;
  empty?: React.ReactNode;
  zebra?: boolean;
  compact?: boolean;
  onRowOpen?: (row: T) => void;
  selectedKey?: string | null;
  maxHeight?: number | string;
}

export default function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  loading = false,
  empty,
  zebra = true,
  compact = false,
  onRowOpen,
  selectedKey,
  maxHeight,
}: DataTableProps<T>) {
  const [active, setActive] = useState(-1);
  const rowRefs = useRef<(HTMLTableRowElement | null)[]>([]);
  const focusRow = (i: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, i));
    setActive(next);
    rowRefs.current[next]?.focus();
  };
  const cell = (row: T, col: DataTableColumn<T>) =>
    col.render ? col.render(row) : ((row as Record<string, unknown>)[col.key] as React.ReactNode);
  const rowH = compact ? 'h-[var(--row-h-compact)]' : 'h-[var(--row-h)]';

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card">
      <div className="overflow-auto" style={{ maxHeight }}>
        <table className="w-full border-collapse text-sm">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  style={{ width: c.width }}
                  className={`sticky top-0 z-10 border-b border-border bg-surface-2 px-3 py-2.5 text-xs font-semibold text-fg-muted ${
                    c.numeric ? 'text-right' : 'text-left'
                  }`}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody aria-busy={loading || undefined}>
            {loading &&
              Array.from({ length: 5 }, (_, i) => (
                <tr key={`sk-${i}`} className={rowH}>
                  {columns.map((c) => (
                    <td key={c.key} className="border-b border-border px-3">
                      <div className="h-3 w-3/4 animate-pulse rounded-sm bg-surface-3" />
                    </td>
                  ))}
                </tr>
              ))}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={columns.length}>{empty ?? <EmptyState title="Nothing here yet" />}</td>
              </tr>
            )}
            {!loading &&
              rows.map((row, i) => {
                const key = rowKey(row);
                const selected = selectedKey === key;
                return (
                  <tr
                    key={key}
                    ref={(el) => {
                      rowRefs.current[i] = el;
                    }}
                    tabIndex={i === Math.max(active, 0) ? 0 : -1}
                    aria-selected={onRowOpen ? selected : undefined}
                    onFocus={() => setActive(i)}
                    onClick={onRowOpen ? () => onRowOpen(row) : undefined}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown') focusRow(i + 1);
                      else if (e.key === 'ArrowUp') focusRow(i - 1);
                      else if (e.key === 'Home') focusRow(0);
                      else if (e.key === 'End') focusRow(rows.length - 1);
                      else if (e.key === 'Enter' && onRowOpen && e.target === e.currentTarget) onRowOpen(row);
                      else return;
                      e.preventDefault();
                    }}
                    className={`${rowH} border-b border-border outline-none transition-colors focus-visible:bg-brand-soft ${
                      selected ? 'bg-brand-soft' : zebra && i % 2 === 1 ? 'bg-surface-2' : ''
                    } ${onRowOpen ? 'cursor-pointer hover:bg-surface-3' : 'hover:bg-surface-2'}`}
                  >
                    {columns.map((c) => (
                      <td key={c.key} className={`px-3 py-2.5 text-sm text-fg ${c.numeric ? 'num text-right' : ''}`}>
                        {cell(row, c)}
                      </td>
                    ))}
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
