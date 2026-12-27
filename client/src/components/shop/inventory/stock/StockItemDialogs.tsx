import { Link } from 'react-router-dom';
import {buildBeforeAfterByMovementId} from '../movements/movementsLogic';
/**
 * Item dialogs used by the Stock master: stock history (movements of one item), transfer between
 * locations and a quick stock adjustment. Posting is unchanged: the same InventoryContext calls as before.
 */
import React, { useEffect, useRef, useState } from 'react';
import Modal from '../../../ui/Modal';
import Button from '../../../ui/Button';
import Input from '../../../ui/Input';
import Select from '../../../ui/Select';
import Badge, { type BadgeTone } from '../../../ui/Badge';
import { shopApi } from '../../../../services/shopApi';
import type { InventoryItem, StockMovement, Warehouse } from '../../../../types/inventory';

const moveTone = (t: string): BadgeTone =>
    t === 'Sale' || t === 'MobileSale' ? 'bad' : t === 'Purchase' || t === 'Return' ? 'ok' : t === 'Transfer' ? 'info' : t === 'Adjustment' ? 'warn' : 'muted';

export function HistoryDialog({ item, warehouses, open, onClose }: { item: InventoryItem | null; warehouses: Warehouse[]; open: boolean; onClose: () => void }) {
    const [search,setSearch]=useState('');
    useEffect(()=>setSearch(''),[item?.id]);
    const [failed,setFailed]=useState(false);
    const [rows, setRows] = useState<StockMovement[]>([]);
    const [loading, setLoading] = useState(false);
    useEffect(() => {
        if (!open || !item?.id || String(item.id).startsWith('pending-')) {
            setRows([]);
            return;
        }
        let cancelled = false;
        setLoading(true);setFailed(false);setSearch('');
        shopApi
            .getMovements(item.id)
            .then((list) => {
                if (cancelled) return;
                setRows(
                    (list || []).map((m: any) => ({
                        id: m.id,
                        itemId: m.product_id,
                        itemName: m.product_name || 'Unknown Item',
                        type: m.type,
                        quantity: parseFloat(m.quantity),
                        beforeQty: 0,
                        afterQty: 0,
                        warehouseId: m.warehouse_id,
                        businessRef:m.business_ref,
                        referenceId: m.reference_id || 'N/A',
                        timestamp: m.created_at,
                        userId: m.user_id || 'system',
                        notes: m.reason,
                    }))
                );
            })
            .catch(() => {if(!cancelled){setFailed(true);setRows([])}})
            .finally(() => !cancelled && setLoading(false));
        return () => {
            cancelled = true;
        };
    }, [open, item?.id]);

    const balances=buildBeforeAfterByMovementId(rows,item?[item]:[]);
    return (
        <Modal reportView isOpen={open} onClose={onClose} title={`Stock history — ${item?.name ?? ''}`} size="lg">
            <div className="space-y-3">
                <div className="flex items-center justify-between text-sm">
                    <span className="font-mono text-fg-muted">{item?.sku}</span>
                    <span className="text-fg-muted">
                        On hand now: <b className="font-mono text-fg">{item?.onHand} {item?.unit}</b>
                    </span>
                </div>
                <input className="input" type="search" value={search} placeholder="Search type or reference" aria-label="Search history" onChange={e=>setSearch(e.target.value)}/>
                <div className="max-h-[60vh] overflow-auto rounded-[12px] border border-border">
                    <table className="w-full border-collapse text-sm">
                        <thead>
                            <tr className="[&_th]:sticky [&_th]:top-0 [&_th]:border-b [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:text-caption [&_th]:font-semibold [&_th]:text-fg-muted">
                                <th>Date</th>
                                <th>Type</th>
                                <th>Location</th>
                                <th className="!text-right">Qty</th>
                                <th>Before → After</th>
                                <th>Reference</th>
                            </tr>
                        </thead>
                        <tbody>
                            {loading ? (
                                <tr>
                                    <td colSpan={5} className="px-3 py-10 text-center text-fg-muted">Loading history…</td>
                                </tr>
                            ) : rows.length === 0 ? (
                                <tr>
                                    <td colSpan={5} className="px-3 py-10 text-center text-fg-muted">{failed?'History unavailable':'No stock changes recorded for this item.'}</td>
                                </tr>
                            ) : (
                                rows.filter(m=>[m.type,m.referenceId,m.businessRef].some(v=>v?.toLowerCase().includes(search.trim().replace(/^#/,'').toLowerCase()))).map((m) => (
                                    <tr key={m.id} className="[&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-2">
                                        <td className="whitespace-nowrap text-fg-muted">
                                            {new Date(m.timestamp).toLocaleDateString()} {new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit',second:'2-digit' })}
                                        </td>
                                        <td>
                                            <Badge tone={moveTone(m.type)}>{m.type}</Badge>
                                        </td>
                                        <td className="text-fg-muted">{warehouses.find((w) => w.id === m.warehouseId)?.name || '—'}</td>
                                        <td className={`text-right font-mono tabular-nums ${m.quantity > 0 ? 'text-success' : 'text-danger'}`}>
                                            {m.quantity > 0 ? '+' : ''}
                                            {m.quantity}
                                        </td>
                                        <td>{balances.has(m.id)?balances.get(m.id)!.before+' → '+balances.get(m.id)!.after:'—'}</td>
                                        <td className="font-mono text-caption text-fg-subtle">{m.businessRef&&m.referenceId?
                                          <Link className="underline" to={m.type.startsWith('Hybrid ')?'/order-center?kind=cart&order='+encodeURIComponent(m.referenceId):
                                            '/accounting/source/'+(m.type==='Sale'?'sale':'purchases')+'/'+encodeURIComponent(m.referenceId)}>{m.businessRef}</Link>:m.referenceId}</td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        </Modal>
    );
}

export interface TransferInput {
    sourceWarehouseId: string;
    destinationWarehouseId: string;
    quantity: number;
    notes: string;
}

export function TransferDialog({ item, warehouses, open, onClose, onConfirm }: { item: InventoryItem | null; warehouses: Warehouse[]; open: boolean; onClose: () => void; onConfirm: (d: TransferInput, key: string) => Promise<void> }) {
    const empty: TransferInput = { sourceWarehouseId: '', destinationWarehouseId: '', quantity: 0, notes: '' };
    const [d, setD] = useState<TransferInput>(empty);
    // uat.32: one key per opened dialog, so a double click or a retry moves the stock once; the server's refusal is shown.
    const key = useRef('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const confirm = async () => {
        setBusy(true); setError('');
        try { await onConfirm(d, key.current); } catch (e: any) { setError(e?.message || 'Transfer not made. Check the stock before retrying.'); } finally { setBusy(false); }
    };
    useEffect(() => {
        if (open) { setD(empty); setError(''); key.current = `trf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);
    return (
        <Modal isOpen={open} onClose={onClose} title={`Transfer stock — ${item?.name ?? ''}`}>
            <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                    <Select label="From" value={d.sourceWarehouseId} onChange={(e) => setD({ ...d, sourceWarehouseId: e.target.value })}>
                        <option value="">Choose location</option>
                        {warehouses.map((wh) => (
                            <option key={wh.id} value={wh.id}>{wh.name}</option>
                        ))}
                    </Select>
                    <Select label="To" value={d.destinationWarehouseId} onChange={(e) => setD({ ...d, destinationWarehouseId: e.target.value })}>
                        <option value="">Choose location</option>
                        {warehouses.map((wh) => (
                            <option key={wh.id} value={wh.id}>{wh.name}</option>
                        ))}
                    </Select>
                </div>
                <Input label="Quantity" type="number" value={d.quantity} onChange={(e) => setD({ ...d, quantity: Number(e.target.value) })} />
                <Input label="Note" placeholder="Reason for the transfer…" value={d.notes} onChange={(e) => setD({ ...d, notes: e.target.value })} />
                {error && <p role="alert">{error}</p>}
                <div className="flex justify-end gap-2">
                    <Button variant="secondary" onClick={onClose}>Cancel</Button>
                    <Button onClick={confirm} disabled={busy || !d.sourceWarehouseId || !d.destinationWarehouseId || !d.quantity}>
                        Transfer
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

export interface AdjustInput {
    warehouseId: string;
    type: 'Increase' | 'Decrease';
    quantity: number;
    reason: string;
}

export function AdjustDialog({
    item,
    warehouses,
    open,
    initialType = 'Increase',
    onClose,
    onConfirm,
}: {
    item: InventoryItem | null;
    warehouses: Warehouse[];
    open: boolean;
    initialType?: 'Increase' | 'Decrease';
    onClose: () => void;
    onConfirm: (d: AdjustInput,key:string) => Promise<void>;
}) {
    const [d, setD] = useState<AdjustInput>({ warehouseId: '', type: 'Increase', quantity: 0, reason: '' });
    const onlyWarehouseId = warehouses.length === 1 ? warehouses[0].id : '';
    useEffect(() => {
        if (open) setD({ warehouseId: onlyWarehouseId, type: initialType, quantity: 0, reason: '' });
    }, [open, initialType, onlyWarehouseId]);
    const [busy,setBusy]=useState(false);
    const [error,setError]=useState('');
    const retry=React.useRef({body:'',key:''});
    const stock=Number(item?.warehouseStock[d.warehouseId]??0);
    const available=Number(item?.warehouseSellable?.[d.warehouseId]??(stock-(item?.warehouseReserved?.[d.warehouseId]??0)));
    const invalid=d.type==='Decrease'&&d.quantity>available;
    const save=async()=>{
        if(busy||invalid||d.quantity<=0)return;
        const body=JSON.stringify([item?.id,d]);
        if(body!==retry.current.body)retry.current={body,key:crypto.randomUUID()};
        setBusy(true);
        setError('');
        try{await onConfirm(d,retry.current.key);retry.current={body:'',key:''}}
        catch{setError('Adjustment not confirmed. Check inventory before retrying.')}
        finally{setBusy(false)}
    };
    return (
        <Modal isOpen={open} onClose={onClose} title={item ? `Adjust stock — ${item.name}` : 'Adjust stock'} size="md">
            <div className="space-y-4">
                {item && (
                    <div className="grid grid-cols-3 gap-2 rounded-[12px] border border-border bg-surface-2 p-3 text-sm">
                        <div className="min-w-0">
                            <p className="text-caption text-fg-subtle">SKU</p>
                            <p className="truncate font-mono font-semibold">{item.sku}</p>
                        </div>
                        <div>
                            <p className="text-caption text-fg-subtle">On hand</p>
                            <p className="font-mono font-semibold tabular-nums">{d.warehouseId?stock:item.onHand} {item.unit}</p>
                        </div>
                        <div>
                            <p className="text-caption text-fg-subtle">Available</p>
                            <p className="font-mono font-semibold tabular-nums">{d.warehouseId?available:item.available} {item.unit}</p>
                        </div>
                    </div>
                )}
                {warehouses.length > 1 && (
                    <Select label="Location" value={d.warehouseId} onChange={(e) => setD({ ...d, warehouseId: e.target.value })}>
                        <option value="">Choose location</option>
                        {warehouses.map((wh) => (
                            <option key={wh.id} value={wh.id}>{wh.name}</option>
                        ))}
                    </Select>
                )}
                <div className="grid grid-cols-2 gap-4">
                    <Select label="Change" value={d.type} onChange={(e) => setD({ ...d, type: e.target.value as AdjustInput['type'] })}>
                        <option value="Increase">Add stock (+)</option>
                        <option value="Decrease">Remove stock (−)</option>
                    </Select>
                    <Input label="Quantity" type="number" min={0} value={d.quantity} onChange={(e) => setD({ ...d, quantity: Number(e.target.value) })} />
                </div>
                {d.warehouseId&&d.quantity>0&&<p role="status">{invalid?'Not enough available stock':stock+' → '+Number((stock+(d.type==='Decrease'?-1:1)*d.quantity).toFixed(4))}</p>}
                {error&&<p role="alert">{error}</p>}
                <Input label="Reason" placeholder="Broken, found, gift…" value={d.reason} onChange={(e) => setD({ ...d, reason: e.target.value })} />
                <div className="flex justify-end gap-2">
                    <Button variant="secondary" onClick={onClose}>Cancel</Button>
                    <Button onClick={()=>void save()} disabled={busy||invalid||!d.warehouseId || !(d.quantity>0)}>
                        Save adjustment
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
