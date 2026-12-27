import {shopApi} from '../../../../services/shopApi';
import {IS_STANDALONE} from '../../../../config/edition';
/**
 * New stock adjustment: pick the item (search by name, SKU or barcode; ↑↓ Enter), location, add / remove,
 * quantity, reason and note. Posts through InventoryContext.updateStock exactly as before.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Modal from '../../../ui/Modal';
import Button from '../../../ui/Button';
import Textarea from '../../../ui/Textarea';
import type { InventoryItem, Warehouse } from '../../../../types/inventory';
import { showAppToast } from '../../../../utils/appToast';

export const REASON_CODES = ['Damaged Goods', 'Theft/Loss', 'Found Stock', 'Reconciliation', 'Expired Items', 'Quality Control', 'Data Correction', 'Other'];

const REASON_LABEL: Record<string, string> = {
    'Damaged Goods': 'Damaged',
    'Theft/Loss': 'Lost or stolen',
    'Found Stock': 'Found stock',
    Reconciliation: 'Stock count',
    'Expired Items': 'Expired',
    'Quality Control': 'Quality check',
    'Data Correction': 'Correction',
    Other: 'Other',
};

const pickerLabel = (i: InventoryItem) => `${i.name} · ${i.sku} (now ${i.onHand} ${i.unit})`;

interface Props {
    open: boolean;
    onClose: () => void;
    items: InventoryItem[];
    warehouses: Warehouse[];
    updateStock: (itemId: string, warehouseId: string, delta: number, type: any, referenceId: string, notes?: string,expectedOnHand?:number,firstLot?:string) => unknown;
}

export default function NewAdjustmentDialog({ open, onClose, items, warehouses, updateStock }: Props) {
    const [itemId, setItemId] = useState('');
    const [warehouseId, setWarehouseId] = useState('');
    const [type, setType] = useState<'Increase' | 'Decrease' | 'Count'>('Increase');
    const [quantity, setQuantity] = useState('');
    const [reason, setReason] = useState('');
    const [notes, setNotes] = useState('');
    const [saving, setSaving] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [hi, setHi] = useState(0);
    const pickerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        setItemId('');
        setWarehouseId(warehouses[0]?.id || '');
        setType('Increase');
        setQuantity('');
        setReason('');
        setNotes('');
        setPickerOpen(false);
        setQuery('');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const q = query.trim().toLowerCase();
    const matches = useMemo(
        () => (!q ? items : items.filter((i) => (i.sku || '').toLowerCase().includes(q) || (i.name || '').toLowerCase().includes(q) || (i.barcode || '').toLowerCase().includes(q))),
        [items, q]
    );
    // Long catalogs: show the first 200 matches; typing narrows the list.
    const shown = useMemo(() => matches.slice(0, 200), [matches]);
    const selected = itemId ? items.find((i) => i.id === itemId) : undefined;
    useEffect(() => setHi(0), [q, pickerOpen]);

    useEffect(() => {
        if (!pickerOpen) return;
        const onDown = (e: MouseEvent) => {
            if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
                setPickerOpen(false);
                setQuery('');
            }
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
    }, [pickerOpen]);

    const choose = useCallback((i: InventoryItem) => {
        setItemId(i.id);
        setPickerOpen(false);
        setQuery('');
    }, []);

    const key=useRef({body:'',id:''});
    const now = Number(selected?.warehouseStock?.[warehouseId]??(warehouses.length===1?selected?.onHand:0))||0;
    const available=Number(selected?.warehouseSellable?.[warehouseId]??(now-(selected?.warehouseReserved?.[warehouseId]??0)));
    const qtyNum=Number(quantity);
    const delta=type==='Count'?qtyNum-now:type==='Increase'?qtyNum:-qtyNum;
    const scope=JSON.stringify([itemId,warehouseId]);
    const [lots,setLots]=useState<{scope:string;rows:Awaited<ReturnType<typeof shopApi.getAdjustmentLots>>['rows'];error?:boolean}>();
    const [confirmed,setConfirmed]=useState('');
    useEffect(()=>{
      let current=true;
      setConfirmed('');setLots(undefined);
      if(open&&IS_STANDALONE&&itemId&&warehouseId){
        shopApi.getAdjustmentLots(itemId,warehouseId).then(r=>{
          if(current)setLots({scope,rows:r.rows});
        },()=>{if(current)setLots({scope,rows:[],error:true})});
      }
      return ()=>{current=false};
    },[scope,open]);
    const first=lots?.scope===scope?lots.rows.find(r=>r.eligible):undefined;
    const needsLot=IS_STANDALONE&&delta<0;
    const pending=needsLot&&(lots?.scope!==scope||!!lots?.error||!!first&&confirmed!==first.id);
    const invalid=!Number.isFinite(delta)||qtyNum<0||delta===0||-delta>available;
    const mismatch=(delta>0&&['Damaged Goods','Theft/Loss','Expired Items'].includes(reason))||(delta<0&&reason==='Found Stock');
    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!itemId || !warehouseId || !quantity || !reason) {
            showAppToast('Choose the item, location, quantity and reason.', 'error');
            return;
        }
        if(saving||invalid||mismatch||pending)return;
        const body=JSON.stringify([itemId,warehouseId,delta,reason,notes,now]);
        if(body!==key.current.body)key.current={body,id:crypto.randomUUID()};
        setSaving(true);
        try {
            await updateStock(itemId,warehouseId,delta,'Adjustment',key.current.id,reason+(notes?': '+notes:''),type==='Count'?now:undefined,needsLot?(first?.id??''):undefined);
            key.current={body:'',id:''};
            showAppToast('Stock adjusted', 'success');
            onClose();
        } catch (err: any) {
            showAppToast(`Not saved: ${err?.message || 'unknown error'}`, 'error');
        } finally {
            setSaving(false);
        }
    };


    return (
        <Modal isOpen={open} onClose={onClose} title="New stock adjustment" size="lg">
            <form onSubmit={submit} className="space-y-4">
                <div ref={pickerRef}>
                    <label htmlFor="stock-adjust-item" className="label mb-1 block">Item</label>
                    <div className="relative">
                        <input
                            id="stock-adjust-item"
                            type="text"
                            autoComplete="off"
                            role="combobox"
                            aria-expanded={pickerOpen}
                            aria-controls={pickerOpen && shown.length ? 'stock-adjust-item-listbox' : undefined}
                            aria-activedescendant={pickerOpen && shown[hi] ? `stock-adjust-item-opt-${shown[hi].id}` : undefined}
                            placeholder="Search name, SKU or barcode…"
                            className="input"
                            value={pickerOpen ? query : selected ? pickerLabel(selected) : ''}
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setPickerOpen(true);
                                if (itemId) setItemId('');
                            }}
                            onFocus={() => {
                                setPickerOpen(true);
                                setQuery('');
                            }}
                            onKeyDown={(e) => {
                                if (!pickerOpen && (e.key === 'ArrowDown' || e.key === 'Enter')) {
                                    setPickerOpen(true);
                                    e.preventDefault();
                                    return;
                                }
                                if (!pickerOpen) return;
                                if (e.key === 'Escape') {
                                    setPickerOpen(false);
                                    setQuery('');
                                } else if (e.key === 'ArrowDown') setHi((h) => (shown.length ? (h + 1) % shown.length : 0));
                                else if (e.key === 'ArrowUp') setHi((h) => (shown.length ? (h - 1 + shown.length) % shown.length : 0));
                                else if (e.key === 'Enter' && shown[hi]) choose(shown[hi]);
                                else return;
                                e.preventDefault();
                            }}
                        />
                        {pickerOpen && (
                            <div
                                id="stock-adjust-item-listbox"
                                role="listbox"
                                className="absolute z-50 mt-1 max-h-60 w-full overflow-auto rounded-md border border-border bg-surface-1 py-1 shadow-soft"
                            >
                                {shown.length === 0 ? (
                                    <div className="px-3 py-2.5 text-sm text-fg-muted">No items match.</div>
                                ) : (
                                    shown.map((i, idx) => (
                                        <div
                                            key={i.id}
                                            id={`stock-adjust-item-opt-${i.id}`}
                                            role="option"
                                            aria-selected={itemId === i.id}
                                            className={`cursor-pointer px-3 py-2 text-sm ${idx === hi ? 'bg-brand-soft text-fg' : 'text-fg hover:bg-surface-2'}`}
                                            onMouseEnter={() => setHi(idx)}
                                            onMouseDown={(ev) => {
                                                ev.preventDefault();
                                                choose(i);
                                            }}
                                        >
                                            {pickerLabel(i)}
                                        </div>
                                    ))
                                )}
                            </div>
                        )}
                    </div>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {warehouses.length > 1 && (
                        <label className="block">
                            <span className="label mb-1 block">Location</span>
                            <select className="input" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} required>
                                {warehouses.map((wh) => (
                                    <option key={wh.id} value={wh.id}>{wh.name}</option>
                                ))}
                            </select>
                        </label>
                    )}
                    <label className="block">
                        <span className="label mb-1 block">Change</span>
                        <select className="input" value={type} onChange={(e) => setType(e.target.value as 'Increase' | 'Decrease' | 'Count')}>
                            <option value="Increase">Add stock (+)</option>
                            <option value="Count">Physical count</option>
                            <option value="Decrease">Remove stock (−)</option>
                        </select>
                    </label>
                    <label className="block">
                        <span className="label mb-1 block">Quantity</span>
                        <input className="input" type="number" min={type==='Count'?0:0.01} step="0.01" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0" required />
                    </label>
                    <label className="block">
                        <span className="label mb-1 block">Reason</span>
                        <select className="input" value={reason} onChange={(e) => setReason(e.target.value)} required>
                            <option value="">Choose a reason</option>
                            {REASON_CODES.map((c) => (
                                <option key={c} value={c}>{REASON_LABEL[c] ?? c}</option>
                            ))}
                        </select>
                    </label>
                </div>
                <Textarea label="Note" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional details…" rows={2} />

                {selected&&quantity&&invalid&&<p role="alert">Check the quantity. Available at this location {available} {selected.unit}. A count must change the balance.</p>}
                {mismatch&&<p role="alert">Choose a reason matching the direction of this change.</p>}
                {lots?.scope===scope&&lots.error&&<p role="alert">Batch information unavailable. Reconnect and reselect the location.</p>}
                {lots?.scope===scope&&lots.rows.length>0&&<details open={needsLot}>
                  <summary>Location batches · Earliest expiry first</summary>
                  {lots.rows.map(l=><p key={l.id}>{l.batch_no||'Unnumbered'} · {Number(l.quantity_remaining)} · {l.expiry||'No expiry'} {!l.eligible&&'· Expired'}</p>)}
                  {needsLot&&first&&<label><input type="checkbox" checked={confirmed===first.id} onChange={e=>setConfirmed(e.target.checked?first.id:'')}/> Confirm removal starting with {first.batch_no||'the first eligible batch'} and continuing in expiry order.</label>}
                </details>}
                {selected&&reason==='Expired Items'&&first?.expiry&&<p role="alert">The next eligible batch expires {first.expiry}. Verify the physical lot before continuing.</p>}
                {selected && quantity && !invalid && (
                    <div className={`flex items-center justify-between rounded-md border p-3 text-sm ${type === 'Increase' ? 'border-success bg-success-soft' : 'border-danger bg-danger-soft'}`}>
                        <span className="font-semibold text-fg">{selected.name}</span>
                        <span className="font-mono tabular-nums text-fg">
                            {now} → <b>{Number((now+delta).toFixed(4))}</b> {selected.unit}
                        </span>
                    </div>
                )}

                <div className="flex justify-end gap-2 border-t border-border pt-3">
                    <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
                    <Button type="submit" variant={type === 'Increase' ? 'primary' : 'danger'} loading={saving} disabled={invalid||mismatch||pending||!quantity}>
                        Save adjustment
                    </Button>
                </div>
            </form>
        </Modal>
    );
}
