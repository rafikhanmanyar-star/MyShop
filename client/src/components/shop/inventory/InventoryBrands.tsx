import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Pencil, Plus, Search, Tag, Trash2 } from 'lucide-react';
import { shopApi, type ShopBrand } from '../../../services/shopApi';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Modal from '../../ui/Modal';
import KpiTile from '../../ui/KpiTile';
import EmptyState from '../../ui/EmptyState';
import { useInventory } from '../../../context/InventoryContext';
import { showAppToast } from '../../../utils/appToast';

const RECENT_DAYS = 7;

/** Brands tab: list with item counts, add / rename / delete (same brand API as before). */
const InventoryBrands: React.FC = () => {
    const { items } = useInventory();
    const [brands, setBrands] = useState<ShopBrand[]>([]);
    const [loading, setLoading] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [formName, setFormName] = useState('');
    const [saving, setSaving] = useState(false);

    const loadBrands = useCallback(async () => {
        try {
            setLoading(true);
            const list = await shopApi.getShopBrands();
            setBrands(Array.isArray(list) ? list : []);
        } catch (e: any) {
            showAppToast(e?.message || 'Failed to load brands', 'error');
            setBrands([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadBrands();
    }, [loadBrands]);

    const filtered = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        let rows = [...brands].sort((a, b) => a.name.localeCompare(b.name));
        if (q) rows = rows.filter((b) => b.name.toLowerCase().includes(q));
        return rows;
    }, [brands, searchQuery]);

    const recentlyUpdatedCount = useMemo(() => {
        const cutoff = Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000;
        return brands.filter((b) => b.updated_at && new Date(b.updated_at).getTime() >= cutoff).length;
    }, [brands]);

    const itemCount = useMemo(() => {
        const m = new Map<string, number>();
        for (const i of items) if (i.brandId) m.set(i.brandId, (m.get(i.brandId) ?? 0) + 1);
        return m;
    }, [items]);

    const openAdd = () => {
        setEditingId(null);
        setFormName('');
        setIsModalOpen(true);
    };

    const openEdit = (b: ShopBrand) => {
        setEditingId(b.id);
        setFormName(b.name);
        setIsModalOpen(true);
    };

    const handleSave = async () => {
        const n = formName.trim();
        if (!n) {
            showAppToast('Enter a brand name', 'error');
            return;
        }
        setSaving(true);
        try {
            if (editingId) {
                await shopApi.updateShopBrand(editingId, { name: n });
                showAppToast('Brand updated', 'success');
            } else {
                await shopApi.createShopBrand({ name: n });
                showAppToast('Brand created', 'success');
            }
            setIsModalOpen(false);
            await loadBrands();
        } catch (e: any) {
            showAppToast(e?.message || 'Save failed', 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (b: ShopBrand) => {
        if (!window.confirm(`Delete brand "${b.name}"? Items with this brand keep their details; only the brand is removed from them.`)) return;
        try {
            await shopApi.deleteShopBrand(b.id);
            showAppToast('Brand deleted', 'success');
            await loadBrands();
        } catch (e: any) {
            showAppToast(e?.message || 'Delete failed', 'error');
        }
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-fg-muted">Brands shown on items, in the item form and in the mobile app filter.</p>
                <Button onClick={openAdd}>
                    <Plus aria-hidden className="size-4" />
                    Add brand
                </Button>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:max-w-md">
                <KpiTile label="Brands" value={loading ? '—' : brands.length} />
                <KpiTile label={`Changed in the last ${RECENT_DAYS} days`} value={loading ? '—' : recentlyUpdatedCount} />
            </div>

            <div className="relative w-[280px] max-w-full">
                <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                <input
                    type="search"
                    placeholder="Search brands…"
                    aria-label="Search brands"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="input h-9 pl-9"
                />
            </div>

            <section className="min-h-0 flex-1 overflow-auto rounded-[14px] border border-border bg-surface-1 shadow-sm">
                {loading && brands.length === 0 ? (
                    <p className="py-10 text-center text-sm text-fg-muted">Loading brands…</p>
                ) : filtered.length === 0 ? (
                    <EmptyState
                        icon={<Tag />}
                        title={brands.length === 0 ? 'No brands yet' : 'No brands match'}
                        description={brands.length === 0 ? 'Add a brand to use it on items.' : 'Try another search.'}
                    />
                ) : (
                    <table className="w-full border-collapse text-sm">
                        <thead>
                            <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                                <th>Brand</th>
                                <th className="!text-right">Items</th>
                                <th>Last changed</th>
                                <th />
                            </tr>
                        </thead>
                        <tbody>
                            {filtered.map((b) => (
                                <tr key={b.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5 hover:[&_td]:bg-surface-2">
                                    <td className="font-semibold text-fg">{b.name}</td>
                                    <td className="text-right font-mono tabular-nums text-fg-muted">{itemCount.get(b.id) ?? 0}</td>
                                    <td className="text-fg-muted">{b.updated_at ? new Date(b.updated_at).toLocaleDateString() : '—'}</td>
                                    <td className="whitespace-nowrap text-right">
                                        <Button size="sm" variant="ghost" onClick={() => openEdit(b)} aria-label={`Edit ${b.name}`}>
                                            <Pencil aria-hidden className="size-3.5" />
                                            Edit
                                        </Button>
                                        <Button size="sm" variant="ghost" className="text-danger hover:text-danger" onClick={() => handleDelete(b)} aria-label={`Delete ${b.name}`}>
                                            <Trash2 aria-hidden className="size-3.5" />
                                            Delete
                                        </Button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            <Modal isOpen={isModalOpen} onClose={() => !saving && setIsModalOpen(false)} title={editingId ? 'Edit brand' : 'Add brand'} size="sm">
                <div className="space-y-4 p-1">
                    <Input label="Brand name" value={formName} onChange={(e) => setFormName(e.target.value)} placeholder="e.g. Nestlé" autoFocus />
                    <div className="flex justify-end gap-2 pt-2">
                        <Button variant="secondary" onClick={() => setIsModalOpen(false)} disabled={saving}>
                            Cancel
                        </Button>
                        <Button onClick={handleSave} loading={saving}>
                            Save
                        </Button>
                    </div>
                </div>
            </Modal>
        </div>
    );
};

export default InventoryBrands;
