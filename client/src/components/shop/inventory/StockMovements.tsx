/**
 * Movements tab: every stock change (sales, purchases, adjustments, returns, transfers) with before → after,
 * type chips, search, date range, location (when there are several) and CSV export (ticked rows, else all shown).
 * Read-only: nothing here changes stock.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { useInventory } from '../../../context/InventoryContext';
import {Link} from 'react-router-dom';
import { getSetupStatus,hasFeature, IS_STANDALONE } from '../../../config/edition';
import { createCoalescedRunner, DASHBOARD_EVENTS, onShopData } from '../../../services/shopDataEvents';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import type { StockMovement } from '../../../types/inventory';
import {
    balancesFor,
    buildBeforeAfterByMovementId,
    escapeCsvCell,
    formatRefDisplay,
    matchesLedgerTab,
    typeLabel,
    typeTone,
    type LedgerTab,
} from './movements/movementsLogic';

const PAGE_SIZE = 100;

const StockMovements: React.FC = () => {
    const { movements, warehouses, items, loadMovements } = useInventory();
    const [ledgerTab, setLedgerTab] = useState<LedgerTab>('all');
    const [search, setSearch] = useState('');
    const [shown,setShown]=useState(PAGE_SIZE);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
    const [dateFrom, setDateFrom] = useState('');
    const [dateTo, setDateTo] = useState('');
    const [warehouseFilterId, setWarehouseFilterId] = useState('');

    useEffect(() => {
        if (!IS_STANDALONE) {
            void loadMovements();
            return;
        }
        const reload = createCoalescedRunner(loadMovements);
        const unsubscribe = onShopData(DASHBOARD_EVENTS, reload);
        window.addEventListener('app:reconnected', reload);
        reload();
        return () => {
            unsubscribe();
            window.removeEventListener('app:reconnected', reload);
        };
    }, [loadMovements]);

    const beforeAfterMap = useMemo(() => buildBeforeAfterByMovementId(movements, items), [movements, items]);
    const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
    const whName = useCallback((id: string) => warehouses.find((w) => w.id === id)?.name || '—', [warehouses]);

    const filtered = useMemo(() => {
        const q = search.trim().replace(/^#/,'').toLowerCase();
        const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00.000`).getTime() : null;
        const toMs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : null;
        return movements.filter((m) => {
            if (!matchesLedgerTab(m, ledgerTab)) return false;
            if (warehouseFilterId && m.warehouseId !== warehouseFilterId) return false;
            const ts = new Date(m.timestamp).getTime();
            if (fromMs != null && ts < fromMs) return false;
            if (toMs != null && ts > toMs) return false;
            if (!q) return true;
            const sku = (m.sku || itemById.get(m.itemId)?.sku || '').toLowerCase();
            return (m.businessRef||'').toLowerCase().includes(q)||(m.referenceId || '').toLowerCase().includes(q) || sku.includes(q) || (m.itemName || '').toLowerCase().includes(q);
        });
    }, [movements, ledgerTab, search, dateFrom, dateTo, warehouseFilterId, itemById]);

    useEffect(() => {
        setShown(PAGE_SIZE);
        setSelectedIds(new Set());
    }, [ledgerTab, search, dateFrom, dateTo, warehouseFilterId]);

    const pageRows=useMemo(()=>filtered.slice(0,shown),[filtered,shown]);
    const pageIds = pageRows.map((r) => r.id);
    const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
    const somePageSelected = pageIds.some((id) => selectedIds.has(id)) && !allPageSelected;

    const toggleSelectAllPage = () =>
        setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of pageIds) {
                if (allPageSelected) next.delete(id);
                else next.add(id);
            }
            return next;
        });
    const toggleRow = (id: string) =>
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const exportRows = (rows: StockMovement[]) => {
        const header = ['Timestamp', 'Item', 'SKU', 'Event', 'Warehouse', 'Qty change', 'Before', 'After', 'Reference', 'Record ID'];
        const lines = rows.map((m) => {
            const wh = warehouses.find((w) => w.id === m.warehouseId)?.code || '';
            const sku = m.sku || itemById.get(m.itemId)?.sku || '';
            const bal = balancesFor(m, beforeAfterMap);
            const cells = [new Date(m.timestamp).toISOString(), m.itemName, sku, m.type, wh, String(m.quantity), bal ? String(bal.before) : '', bal ? String(bal.after) : '', m.businessRef||m.referenceId || '',m.referenceId||''];
            return cells.map((c) => escapeCsvCell(String(c))).join(',');
        });
        const csv = '﻿' + [header.join(','), ...lines].join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `inventory-movements-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };
    const onExport = () => {
        const ticked = filtered.filter((m) => selectedIds.has(m.id));
        exportRows(ticked.length ? ticked : filtered);
    };

    const chips: [LedgerTab, string][] = [
        ['all', 'All'],
        ['sales', 'Sales'],
        ['purchases', 'Purchases'],
        ['adjustments', 'Adjustments'],
        ['returns', 'Returns'],
    ];
    if(getSetupStatus()?.hybridOrders||movements.some(x=>x.type.startsWith('Hybrid ')))chips.push(['pickup','Hybrid pickup'],['inspected','Hybrid return']);
    if (hasFeature('mobileOrders')) chips.push(['mobile', 'Mobile sales']);

    const from = filtered.length ? 1 : 0;
    const to = pageRows.length;

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative w-[260px] max-w-full">
                        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                        <input type="search" className="input h-9 pl-9" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Item, SKU or reference…" aria-label="Search movements" />
                    </div>
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Movement type">
                        {chips.map(([id, label]) => (
                            <Chip key={id} selected={ledgerTab === id} onToggle={() => setLedgerTab(id)}>
                                {label}
                            </Chip>
                        ))}
                    </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-caption text-fg-muted">
                        From
                        <input type="date" className="input h-9 w-[150px] dark:[color-scheme:dark]" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                    </label>
                    <label className="flex items-center gap-1.5 text-caption text-fg-muted">
                        To
                        <input type="date" className="input h-9 w-[150px] dark:[color-scheme:dark]" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                    </label>
                    {(dateFrom || dateTo) && (
                        <Button size="sm" variant="ghost" onClick={() => { setDateFrom(''); setDateTo(''); }}>
                            Clear dates
                        </Button>
                    )}
                    {warehouses.length > 1 && (
                        <select className="input h-9 w-[180px]" aria-label="Location" value={warehouseFilterId} onChange={(e) => setWarehouseFilterId(e.target.value)}>
                            <option value="">All locations</option>
                            {warehouses.map((w) => (
                                <option key={w.id} value={w.id}>{w.name}</option>
                            ))}
                        </select>
                    )}
                    <Button variant="secondary" onClick={onExport} disabled={!filtered.length}>
                        <Download aria-hidden className="size-4" />
                        Export
                    </Button>
                </div>
            </div>

            <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm">
                <div className="min-h-0 flex-1 overflow-auto" onScroll={e=>{const v=e.currentTarget;if(v.scrollTop+v.clientHeight>=v.scrollHeight-80)setShown(n=>n+PAGE_SIZE)}}>
                    <table className="w-full min-w-[900px] border-collapse text-sm">
                        <thead className="sticky top-0 z-10 bg-surface-1">
                            <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                                <th className="w-10">
                                    <input
                                        type="checkbox"
                                        className="size-4 accent-[var(--brand)]"
                                        checked={allPageSelected}
                                        ref={(el) => {
                                            if (el) el.indeterminate = somePageSelected;
                                        }}
                                        onChange={toggleSelectAllPage}
                                        aria-label="Select all loaded rows"
                                    />
                                </th>
                                <th>When</th>
                                <th>Item</th>
                                <th>Type</th>
                                {warehouses.length > 1 && <th>Location</th>}
                                <th className="!text-right">Change</th>
                                <th>Before → after</th>
                                <th>Reference</th>
                            </tr>
                        </thead>
                        <tbody>
                            {pageRows.length === 0 ? (
                                <tr>
                                    <td colSpan={8} className="px-4 py-16 text-center text-fg-muted">No stock movements match.</td>
                                </tr>
                            ) : (
                                pageRows.map((m) => {
                                    const item = itemById.get(m.itemId);
                                    const sku = m.sku || item?.sku || '';
                                    const bal = balancesFor(m, beforeAfterMap);
                                    const d = new Date(m.timestamp);
                                    return (
                                        <tr key={m.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2 hover:[&_td]:bg-surface-2">
                                            <td>
                                                <input type="checkbox" className="size-4 accent-[var(--brand)]" checked={selectedIds.has(m.id)} onChange={() => toggleRow(m.id)} aria-label={`Select movement ${m.id}`} />
                                            </td>
                                            <td className="whitespace-nowrap">
                                                <div className="text-fg">{d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</div>
                                                <div className="font-mono text-caption text-fg-subtle">{d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                                            </td>
                                            <td>
                                                <div className="max-w-[280px] truncate font-semibold text-fg" title={m.itemName}>{m.itemName}</div>
                                                <div className="font-mono text-caption text-fg-subtle">{sku || `${m.itemId.slice(0, 8)}…`}</div>
                                            </td>
                                            <td>
                                                <Badge tone={typeTone(m.type)}>{typeLabel(m.type)}</Badge>
                                            </td>
                                            {warehouses.length > 1 && <td className="text-fg-muted">{whName(m.warehouseId)}</td>}
                                            <td className={`text-right font-mono font-semibold tabular-nums ${m.quantity < 0 ? 'text-danger' : m.quantity > 0 ? 'text-success' : 'text-fg-muted'}`}>
                                                {m.quantity > 0 ? '+' : ''}
                                                {m.quantity}
                                            </td>
                                            <td className="whitespace-nowrap font-mono tabular-nums text-fg-muted">
                                                {bal ? (
                                                    <>
                                                        {bal.before} <span className="text-fg-subtle">→</span> <span className="text-fg">{bal.after}</span>
                                                    </>
                                                ) : (
                                                    '—'
                                                )}
                                            </td>
                                            <td>
                                                {m.businessRef?<Link className="font-mono text-caption font-semibold text-brand hover:underline"
                                                  to={m.type.startsWith('Hybrid ')?'/order-center?kind=cart&order='+encodeURIComponent(m.referenceId):
                                                  '/accounting/source/'+(m.type==='Sale'?'sale':'purchases')+'/'+encodeURIComponent(m.referenceId)}>{m.businessRef}</Link>:<button
                                                    type="button"
                                                    className="font-mono text-caption font-semibold text-brand hover:underline"
                                                    title="Copy reference"
                                                    onClick={() => {
                                                        const ref = m.referenceId || '';
                                                        if (ref && ref !== 'N/A' && navigator.clipboard?.writeText) void navigator.clipboard.writeText(ref);
                                                    }}
                                                >
                                                    {formatRefDisplay(m.referenceId)}
                                                </button>}
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>
                <div className="flex shrink-0 items-center justify-between border-t border-border px-4 py-2.5 text-caption text-fg-muted">
                    <span>
                        {from}–{to} of {filtered.length.toLocaleString()} movements{selectedIds.size ? ` · ${selectedIds.size} ticked` : ''}
                    </span>
                    {to<filtered.length&&<button type="button" onClick={()=>setShown(n=>n+PAGE_SIZE)}>Show more</button>}
                </div>
            </section>
        </div>
    );
};

export default StockMovements;
