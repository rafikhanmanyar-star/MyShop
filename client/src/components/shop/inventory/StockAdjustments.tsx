/**
 * Adjustments tab: requests waiting for approval (Approve posts them, as before), recent adjustments taken
 * from the stock movements, and "+ New adjustment" (NewAdjustmentDialog → InventoryContext.updateStock).
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { useInventory } from '../../../context/InventoryContext';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import Card from '../../ui/Card';
import EmptyState from '../../ui/EmptyState';
import NewAdjustmentDialog from './adjustments/NewAdjustmentDialog';

import {IS_STANDALONE} from '../../../config/edition';
import {useAuth} from '../../../context/AuthContext';
import {CountReview} from '../bi/CountReview';

const RECENT = 50;

const StockAdjustments: React.FC = () => {
    const { adjustments, approveAdjustment, warehouses, items, updateStock, movements, loadMovements } = useInventory();
    const {user}=useAuth();
    const [count,setCount]=useState(false);
    const canCount=IS_STANDALONE && (user?.role==='admin'||user?.role==='accountant');
    const [open, setOpen] = useState(false);

    useEffect(() => {
        loadMovements();
    }, [loadMovements]);

    const itemName = (id: string) => items.find((i) => i.id === id)?.name || 'Unknown item';
    const whName = (id: string) => warehouses.find((w) => w.id === id)?.name || '—';
    const pending = adjustments.filter((a) => a.status === 'Pending');
    const decided = adjustments.filter((a) => a.status !== 'Pending');
    const recent = useMemo(
        () =>
            movements
                .filter((m) => m.type === 'Adjustment' || m.type === 'Damage' || m.type === 'Shrinkage')
                .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
                .slice(0, RECENT),
        [movements]
    );
    const multi = warehouses.length > 1;

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-fg-muted">Correct stock for damage, loss, found stock or a count. Every change is kept in Movements.</p>
                {canCount && <Button onClick={()=>setCount(true)}>Review stock count</Button>}
                <Button onClick={() => setOpen(true)}>
                    <Plus aria-hidden className="size-4" />
                    New adjustment
                </Button>
            </div>

            {(pending.length > 0 || decided.length > 0) && (
                <Card title="Waiting for approval" subtitle={pending.length ? `${pending.length} to approve` : 'Nothing waiting'} padding="none">
                    <ul className="divide-y divide-border">
                        {[...pending, ...decided].map((a) => (
                            <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                                <div className="min-w-0">
                                    <div className="font-semibold text-fg">{itemName(a.itemId)}</div>
                                    <div className="text-caption text-fg-muted">
                                        {multi ? `${whName(a.warehouseId)} · ` : ''}
                                        {a.reasonCode}
                                    </div>
                                </div>
                                <div className="flex items-center gap-3">
                                    <span className={`font-mono font-semibold tabular-nums ${a.type === 'Increase' ? 'text-success' : 'text-danger'}`}>
                                        {a.type === 'Increase' ? '+' : '−'}
                                        {a.quantity}
                                    </span>
                                    {a.status === 'Pending' ? (
                                        <Button size="sm" onClick={() => approveAdjustment(a.id)}>
                                            Approve
                                        </Button>
                                    ) : (
                                        <Badge tone={a.status === 'Approved' ? 'ok' : 'bad'} title={a.approvedBy ? `By ${a.approvedBy} on ${new Date(a.timestamp).toLocaleDateString()}` : undefined}>
                                            {a.status}
                                        </Badge>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                </Card>
            )}

            <section className="overflow-hidden rounded-[14px] border border-border bg-surface-1 shadow-sm">
                <div className="flex items-center justify-between border-b border-border px-4 py-3">
                    <h3 className="text-ui font-semibold text-fg">Recent adjustments</h3>
                    <span className="text-caption text-fg-subtle">Last {RECENT}</span>
                </div>
                {recent.length === 0 ? (
                    <EmptyState icon={<SlidersHorizontal />} title="No adjustments yet" description="Adjustments you save appear here and in Movements." />
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full min-w-[700px] border-collapse text-sm">
                            <thead>
                                <tr className="[&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3.5 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                                    <th>When</th>
                                    <th>Item</th>
                                    {multi && <th>Location</th>}
                                    <th className="!text-right">Change</th>
                                    <th>Reason</th>
                                </tr>
                            </thead>
                            <tbody>
                                {recent.map((m) => (
                                    <tr key={m.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3.5 [&_td]:py-2.5">
                                        <td className="whitespace-nowrap text-fg-muted">
                                            {new Date(m.timestamp).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}{' '}
                                            {new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                        </td>
                                        <td className="font-semibold text-fg">{m.itemName}</td>
                                        {multi && <td className="text-fg-muted">{whName(m.warehouseId)}</td>}
                                        <td className={`text-right font-mono tabular-nums ${m.quantity < 0 ? 'text-danger' : 'text-success'}`}>
                                            {m.quantity > 0 ? '+' : ''}
                                            {m.quantity}
                                        </td>
                                        <td className="text-fg-muted">{m.notes || '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>

            {canCount && count && <CountReview isOpen={count} onClose={()=>setCount(false)} />}
            <NewAdjustmentDialog open={open} onClose={() => setOpen(false)} items={items} warehouses={warehouses} updateStock={updateStock} />
        </div>
    );
};

export default StockAdjustments;
