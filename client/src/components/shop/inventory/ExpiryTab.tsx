/**
 * Expiry tab: stock batches with an expiry date — Expired · Within 7 days · Within 30 days · All — with search,
 * location (when there are several) and "Correct expiry" per batch (PATCH /shop/inventory/batches/:id/expiry).
 * This is the batch list and correction that lived on the retired inventory dashboard; stock quantities are
 * never changed here.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { useInventory } from '../../../context/InventoryContext';
import { shopApi } from '../../../services/shopApi';
import { showAppToast } from '../../../utils/appToast';
import { userMessageForApiError } from '../../../utils/apiConnectivity';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import Modal from '../../ui/Modal';
import { localYmd } from '../../../utils/localYmd';

export type ExpiryRow = {
    id: string;
    product_id?: string;
    product_name?: string;
    sku?: string;
    warehouse_name?: string;
    batch_no?: string;
    expiry_date?: string | null;
    quantity_remaining?: number | string;
};
export type ExpiryFilter = 'expired' | 'd7' | 'd30' | 'all';

const DAY = 864e5;
/** Whole days from today to the batch's expiry date (negative = expired). */
export function daysLeft(expiry: string | null | undefined, now = new Date()): number | null {
    if (!expiry) return null;
    const d = new Date(localYmd(expiry) + 'T12:00:00');
    if (Number.isNaN(d.getTime())) return null;
    const today = new Date(now);
    today.setHours(12, 0, 0, 0);
    return Math.round((d.getTime() - today.getTime()) / DAY);
}
export function matchesExpiryFilter(r: ExpiryRow, f: ExpiryFilter, now = new Date()): boolean {
    const n = daysLeft(r.expiry_date, now);
    if (f === 'all') return true;
    if (n == null) return false;
    if (f === 'expired') return n < 0;
    if (f === 'd7') return n >= 0 && n <= 7;
    return n >= 0 && n <= 30;
}

const qty = (v: unknown) => Number(v ?? 0).toLocaleString(undefined, { maximumFractionDigits: 3 });

const ExpiryTab: React.FC = () => {
    const { refreshItems } = useInventory();
    const [rows, setRows] = useState<ExpiryRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [filter, setFilter] = useState<ExpiryFilter>('d30');
    const [search, setSearch] = useState('');
    const [location, setLocation] = useState('');
    const [editing, setEditing] = useState<ExpiryRow | null>(null);
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const r = await shopApi.getInventoryExpirySummary();
            setRows(Array.isArray(r?.rows) ? r.rows : []);
        } catch (e: unknown) {
            setError(userMessageForApiError(e, 'Could not load batch expiry dates.'));
        } finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const locations = useMemo(() => [...new Set(rows.map((r) => r.warehouse_name).filter(Boolean) as string[])].sort(), [rows]);
    const counts = useMemo(() => {
        const c: Record<ExpiryFilter, number> = { expired: 0, d7: 0, d30: 0, all: rows.length };
        for (const r of rows) for (const f of ['expired', 'd7', 'd30'] as const) if (matchesExpiryFilter(r, f)) c[f]++;
        return c;
    }, [rows]);
    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        return rows
            .filter((r) => matchesExpiryFilter(r, filter))
            .filter((r) => !location || r.warehouse_name === location)
            .filter((r) => !q || [r.product_name, r.sku, r.batch_no].some((v) => String(v ?? '').toLowerCase().includes(q)))
            .sort((a, b) => (daysLeft(a.expiry_date) ?? 1e9) - (daysLeft(b.expiry_date) ?? 1e9));
    }, [rows, filter, location, search]);

    const openEdit = (r: ExpiryRow) => {
        setDraft(r.expiry_date ? localYmd(r.expiry_date) : '');
        setEditing(r);
    };
    const save = async () => {
        if (!editing) return;
        const d = draft.trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
            showAppToast('Enter a valid date.', 'error');
            return;
        }
        setSaving(true);
        try {
            await shopApi.updateInventoryBatchExpiry(editing.id, { expiryDate: d });
            showAppToast('Batch expiry updated.', 'success');
            setEditing(null);
            await load();
            await refreshItems();
        } catch (e: unknown) {
            showAppToast(userMessageForApiError(e, 'Could not update batch expiry.'), 'error');
        } finally {
            setSaving(false);
        }
    };

    const chips: [ExpiryFilter, string][] = [['expired', 'Expired'], ['d7', 'Within 7 days'], ['d30', 'Within 30 days'], ['all', 'All batches']];

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="inventory-expiry">
            <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-[260px] max-w-full">
                    <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                    <input type="search" className="input h-9 pl-9" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Item, SKU or batch…" aria-label="Search batches" />
                </div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Expiry">
                    {chips.map(([id, label]) => (
                        <Chip key={id} selected={filter === id} onToggle={() => setFilter(id)}>
                            {label} · {counts[id]}
                        </Chip>
                    ))}
                </div>
                {locations.length > 1 && (
                    <select className="input h-9 w-auto" value={location} onChange={(e) => setLocation(e.target.value)} aria-label="Location">
                        <option value="">All locations</option>
                        {locations.map((l) => <option key={l} value={l}>{l}</option>)}
                    </select>
                )}
            </div>
            {error && (
                <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">
                    {error}
                    <Button size="sm" variant="secondary" onClick={() => void load()}>Retry</Button>
                </div>
            )}
            <section className="min-h-0 flex-1 overflow-auto rounded-[14px] border border-border bg-surface-1 shadow-sm">
                <table className="w-full min-w-[720px] border-collapse text-sm">
                    <thead className="sticky top-0">
                        <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                            <th>Item</th><th>Batch</th><th>Location</th><th className="!text-right">Qty left</th><th>Expiry</th><th />
                        </tr>
                    </thead>
                    <tbody>
                        {loading ? (
                            <tr><td colSpan={6} className="px-4 py-10 text-center text-fg-muted">Loading…</td></tr>
                        ) : !shown.length ? (
                            <tr><td colSpan={6} className="px-4 py-10 text-center text-fg-muted">No batches here.</td></tr>
                        ) : shown.map((r) => {
                            const n = daysLeft(r.expiry_date);
                            return (
                                <tr key={r.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2">
                                    <td><div className="font-semibold">{r.product_name || '—'}</div><div className="font-mono text-caption text-fg-muted">{r.sku}</div></td>
                                    <td className="font-mono text-caption">{r.batch_no || '—'}</td>
                                    <td className="text-fg-muted">{r.warehouse_name || '—'}</td>
                                    <td className="text-right font-mono tabular-nums">{qty(r.quantity_remaining)}</td>
                                    <td className="whitespace-nowrap">
                                        {r.expiry_date ? localYmd(r.expiry_date) : '—'}{' '}
                                        {n != null && (
                                            <Badge tone={n < 0 ? 'bad' : n <= 7 ? 'warn' : 'muted'}>
                                                {n < 0 ? `expired ${-n} d ago` : n === 0 ? 'today' : `${n} d left`}
                                            </Badge>
                                        )}
                                    </td>
                                    <td className="text-right"><Button size="sm" variant="ghost" onClick={() => openEdit(r)}>Correct expiry</Button></td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </section>
            <Modal isOpen={!!editing} onClose={() => !saving && setEditing(null)} title="Correct batch expiry" size="sm">
                {editing && (
                    <div className="space-y-4">
                        <div className="space-y-1 text-sm text-fg-muted">
                            <p><span className="font-semibold text-fg">{editing.product_name}</span> <span className="ml-1 font-mono text-caption">{editing.sku}</span></p>
                            <p className="break-all font-mono text-caption">{editing.batch_no}</p>
                            <p>{editing.warehouse_name}</p>
                        </div>
                        <label className="block">
                            <span className="mb-1.5 block text-caption font-semibold text-fg-muted">Expiry date</span>
                            <input type="date" className="input h-9" value={draft} onChange={(e) => setDraft(e.target.value)} disabled={saving} aria-label="Expiry date" />
                        </label>
                        <div className="flex justify-end gap-2 pt-2">
                            <Button variant="secondary" onClick={() => setEditing(null)} disabled={saving}>Cancel</Button>
                            <Button onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
                        </div>
                    </div>
                )}
            </Modal>
        </div>
    );
};

export default ExpiryTab;
