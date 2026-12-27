/**
 * WP-08 POS, Option B (owner decision; prototype `docs/revamp/prototype/pos-option-b.html`): identity · full-width scan
 * box · session on top; cart (with quick picks) left; tender right (400 px); every shortcut at the bottom.
 * Keyboard-first: the scan box keeps focus after every action; with the box empty, + − * / Del act on the selected line.
 * Sale posting is POSContext.completeSale (unchanged payload, parity-tested); the server enforces the day / shift and
 * approvals, the gate and dialogs here only explain them.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePOS } from '../../../../context/POSContext';
import { useAuth } from '../../../../context/AuthContext';
import { useShifts } from '../../../../context/ShiftsContext';
import { hasFeature } from '../../../../config/edition';
import { useSaveBlocked } from '../../../shell/reachability';
import { useConfirm } from '../../../ui/ConfirmDialog';
import { showAppToast } from '../../../../utils/appToast';
import type { POSCartItem, POSProduct } from '../../../../types/pos';
import { useCategoryTree } from '../../../categories/useCategoryTree';
import { categoryLabel } from '../../../categories/categoryTree';
import { AppHeaderToolbar } from '../../../AppHeader';
import DayStatus from '../../day/DayStatus';
import SalesHistoryModal from '../SalesHistoryModal';
import CustomerSelectionModal from '../CustomerSelectionModal';
import { pushRecentProductId } from '../posCatalogStorage';
import { usePosCatalog } from './usePosCatalog';
import ScanBar, { type ScanBarHandle } from './ScanBar';
import CartPanel, { type LineEdit } from './CartPanel';
import QuickPicks, { type PickKind } from './QuickPicks';
import TenderPanel, { type TenderHandle } from './TenderPanel';
import { HeldSalesDrawer, PosBottomBar, PosHelpDialog } from './PosChrome';
import { ApprovalDialog, PinLock } from './PosDialogs';
import { usePosGate } from './PosGate';
import { shopApi, type PosApprovalReason } from '../../../../services/shopApi';

const DENSITY_KEY = 'myshop.pos.density';
const PICKS_KEY = 'myshop.pos.picks.open';
const read = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

export default function PosScreen() {
  const pos = usePOS();
  const { cart, addToCart, updateCartItem, removeFromCart, clearCart, restoreCart, holdSale, heldSales, recallSale, setIsSalesHistoryModalOpen, isCustomerModalOpen, setIsCustomerModalOpen, isSalesHistoryModalOpen, discountTotal, terminals, selectedTerminalId } = pos;
  const { user, tenant } = useAuth();
  const { currentShift } = useShifts();
  const saveBlocked = useSaveBlocked();
  const confirm = useConfirm();
  const catalog = usePosCatalog();
  const { tree } = useCategoryTree();
  const gate = usePosGate();

  const scan = useRef<ScanBarHandle>(null);
  const tender = useRef<TenderHandle>(null);
  const [sel, setSel] = useState(0);
  const [edit, setEdit] = useState<LineEdit>(null);
  const [density, setDensity] = useState(() => read(DENSITY_KEY, 'comfortable'));
  const [picksOpen, setPicksOpen] = useState(() => read(PICKS_KEY, 'false') === 'true');
  const [pickKind, setPickKind] = useState<PickKind>('fast');
  const [pickCat, setPickCat] = useState('');
  const [help, setHelp] = useState(false);
  const [heldOpen, setHeldOpen] = useState(false);
  const [locked, setLocked] = useState(false);
  const [approval, setApproval] = useState<{ reasons: PosApprovalReason[]; retry: (t: string) => void } | null>(null);
  const undo = useRef<POSCartItem[][]>([]);
  const [clock, setClock] = useState(() => new Date());
  // The shop's name (the session's tenant name is not reliable for display).
  const [shopName, setShopName] = useState<string>('');
  useEffect(() => { shopApi.getReceiptSettings().then((r: any) => setShopName(String(r?.shop_name ?? '').trim())).catch(() => undefined); }, []);
  useEffect(() => { const t = setInterval(() => setClock(new Date()), 30000); return () => clearInterval(t); }, []);
  const compact = density === 'compact';
  const refocus = () => setTimeout(() => scan.current?.focus(), 0);

  useEffect(() => { if (sel > cart.length - 1) setSel(Math.max(0, cart.length - 1)); }, [cart.length, sel]);
  useEffect(() => { const on = () => refocus(); window.addEventListener('pos:refocus', on); return () => window.removeEventListener('pos:refocus', on); }, []);
  const snapshot = useCallback(() => { undo.current.push(cart.map((l) => ({ ...l }))); if (undo.current.length > 20) undo.current.shift(); }, [cart]);

  const add = useCallback((p: POSProduct, qty = 1) => {
    snapshot();
    addToCart(p, undefined, qty);
    pushRecentProductId(p.id);
    const idx = cart.findIndex((l) => l.productId === p.id);
    setSel(idx >= 0 ? idx : cart.length);
    refocus();
  }, [addToCart, cart, snapshot]);
  const changeQty = (i: number, delta: number) => {
    const l = cart[i];
    if (!l) return;
    snapshot();
    if (l.quantity + delta <= 0) removeFromCart(l.id);
    else updateCartItem(l.id, { quantity: l.quantity + delta });
    refocus();
  };
  const remove = async (i: number) => {
    const l = cart[i];
    if (!l) return;
    if (l.quantity > 1 && !(await confirm({ title: `Remove ${l.name}?`, body: `${l.quantity} are in the cart.`, confirmLabel: 'Remove', tone: 'danger' }))) return refocus();
    snapshot();
    removeFromCart(l.id);
    refocus();
  };
  const editDone = (v: string | null) => {
    const e = edit;
    setEdit(null);
    if (!e || v == null) return refocus();
    const l = cart.find((x) => x.id === e.lineId);
    const n = Number(v);
    if (!l || !Number.isFinite(n) || n < 0) return refocus();
    snapshot();
    if (e.kind === 'qty') {
      if (n === 0) removeFromCart(l.id);
      else updateCartItem(l.id, { quantity: Math.floor(n) });
    } else updateCartItem(l.id, { unitPrice: Math.round(n * 100) / 100, priceOverridden: true });
    refocus();
  };
  const clear = async () => {
    if (!cart.length) return;
    if (!(await confirm({ title: 'Clear the cart?', body: `${cart.length} line(s) will be removed.`, confirmLabel: 'Clear', tone: 'danger' }))) return refocus();
    snapshot();
    clearCart();
    refocus();
  };
  // UAT25 D-07: recalling a held sale never overwrites a cart in progress. The current cart is held first (so both
  // carts are kept and nothing is posted), or the recall is cancelled and the current cart stays as it was.
  const recall = async (id: string) => {
    setHeldOpen(false);
    if (cart.length) {
      const ok = await confirm({ title: 'Hold the current cart first?', body: `The cart has ${cart.length} line(s). It will be held (F9 to get it back), then the other sale is recalled.`, confirmLabel: 'Hold and recall' });
      if (!ok) return refocus();
      holdSale(`Held ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    } else snapshot();
    recallSale(id);
    refocus();
  };
  const hold = () => {
    if (!cart.length) return;
    holdSale(`Held ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    showAppToast('Sale held · F9 to recall', 'info');
    refocus();
  };
  const onRefused = (err: any, retry: (t: string) => void) => {
    const code = String(err?.code ?? '');
    if (code === 'APPROVAL_REQUIRED' || code === 'APPROVAL_INVALID') {
      setApproval({ reasons: err?.data?.reasons ?? err?.reasons ?? [], retry });
      return;
    }
    showAppToast(String(err?.error || err?.message || 'Not sold.'), 'error', 7000);
    window.dispatchEvent(new Event('myshop:day-changed'));
  };

  const modalOpen = help || heldOpen || locked || !!approval || isCustomerModalOpen || isSalesHistoryModalOpen;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen) return;
      const t = e.target as HTMLElement | null;
      const inScan = t?.id === 'pos-scan-input';
      const scanEmpty = inScan ? !(t as HTMLInputElement).value : true;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') && !inScan;
      const k = e.key;
      const fk: Record<string, () => void> = {
        F1: () => scan.current?.focus(), F3: () => tender.current?.setMethod('online'), F4: hold, F5: () => tender.current?.openDiscount(),
        F6: () => tender.current?.openCustomer(), F8: () => tender.current?.setMethod('khata'), F9: () => setHeldOpen(true),
        F10: () => tender.current?.setMethod('cash'), F11: () => void clear(), F12: () => tender.current?.complete(),
      };
      if (fk[k]) { e.preventDefault(); fk[k](); return; }
      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        const ck = k.toLowerCase();
        if (ck === 'g') { e.preventDefault(); setPicksOpen((v) => { write(PICKS_KEY, String(!v)); return !v; }); return; }
        if (ck === 'l') { e.preventDefault(); setLocked(true); return; }
        if (ck === 'h') { e.preventDefault(); setIsSalesHistoryModalOpen(true); return; }
        if (ck === 'z' && !typing) { e.preventDefault(); const prev = undo.current.pop(); if (prev) restoreCart(prev); refocus(); return; }
      }
      if (typing) return;
      if (k === '?' && !inScan) { e.preventDefault(); setHelp(true); return; }
      if (!scanEmpty || !cart.length) return;
      const line = cart[sel];
      if (!line) return;
      if (k === '+') { e.preventDefault(); changeQty(sel, 1); }
      else if (k === '-') { e.preventDefault(); changeQty(sel, -1); }
      else if (k === '*') { e.preventDefault(); setEdit({ kind: 'qty', lineId: line.id }); }
      else if (k === '/') { e.preventDefault(); setEdit({ kind: 'price', lineId: line.id }); }
      else if (k === 'Delete') { e.preventDefault(); void remove(sel); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const tiles = useMemo(() => {
    if (pickKind !== 'category') return catalog.picks(pickKind);
    return catalog.picks('category', (p) => p.categoryId === pickCat || p.subcategoryId === pickCat);
  }, [catalog, pickKind, pickCat]);
  const terminalName = terminals?.find((t: any) => t.id === (currentShift?.terminal_id ?? selectedTerminalId))?.name ?? null;
  const identity = [terminalName, hasFeature('shifts') ? (currentShift ? 'Shift open' : 'No shift') : null, user?.name].filter(Boolean).join(' · ');
  const lines = cart.map((l) => ({ productId: l.productId, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount }));

  return (
    <div className={`relative flex h-full min-h-0 w-full flex-col gap-2.5 bg-bg px-3 pb-3 pt-2.5 ${compact ? 'text-meta' : 'text-ui'}`} data-testid="pos-screen" data-density={density}>
      <div className="grid grid-cols-1 items-center gap-3 lg:grid-cols-[auto_1fr_auto]">
        <div className="flex items-center gap-2.5">
          <div className="grid size-[34px] place-items-center rounded-[10px] bg-brand font-extrabold text-brand-fg shadow-brand">{(shopName || 'M').slice(0, 1).toUpperCase()}</div>
          <div className="min-w-0"><div className="truncate text-sm font-bold">{shopName || 'MyShop'}</div><div className="truncate text-caption text-fg-muted">{identity}</div></div>
        </div>
        <ScanBar ref={scan} exact={catalog.exact} search={catalog.search} onAdd={add} onEmptyEnter={() => {
          // UAT25 MD-08: Enter on an empty scan box (often a scanner's trailing Enter) never completes a sale.
          // Completion stays an explicit action: F12 / Complete & print, or Enter in the tender's own amount field.
          if (cart.length) showAppToast('To finish this sale press F12 or Complete & print.', 'info', 2500);
        }}
          onArrowsWhenEmpty={(d) => setSel((s) => Math.max(0, Math.min(cart.length - 1, s + d)))}
          onNotFound={(q) => showAppToast(`No item with barcode or SKU “${q}”.`, 'info')} disabled={gate.blocked} />
        <div className="hidden items-center gap-2 text-caption text-fg-muted lg:flex">
          {hasFeature('daySummary') && <DayStatus />}
          <span className="rounded-full border border-border bg-surface-1 px-2.5 py-1 font-mono shadow-sm">{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {clock.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</span>
          <div role="group" aria-label="Density" className="inline-flex rounded-full border border-border bg-surface-1 p-0.5">
            {(['comfortable', 'compact'] as const).map((d) => (
              <button key={d} type="button" aria-pressed={density === d} onClick={() => { setDensity(d); write(DENSITY_KEY, d); refocus(); }} className={`rounded-full px-2 py-0.5 ${density === d ? 'bg-surface-3 font-semibold text-fg' : ''}`}>{d === 'comfortable' ? 'Comfortable' : 'Compact'}</button>
            ))}
          </div>
          <AppHeaderToolbar />
        </div>
      </div>
      <div className="relative grid min-h-0 flex-1 grid-cols-1 gap-3 min-[1000px]:grid-cols-[minmax(0,1fr)_400px]">
        <CartPanel cart={cart} selected={sel} compact={compact} heldCount={heldSales.length} edit={edit}
          categoryName={(l) => { const c = catalog.byId.get(l.productId); const lab = c && c.categoryId && c.categoryId !== 'others' && c.categoryId !== 'General' ? categoryLabel(tree, c.categoryId, c.subcategoryId) : ''; return lab && !/^uncategori[sz]ed$/i.test(lab) ? lab : null; }}
          barcodeOf={(l) => catalog.byId.get(l.productId)?.barcode || null}
          onSelect={(i) => { setSel(i); refocus(); }} onQty={changeQty} onRemove={(i) => void remove(i)} onEditDone={editDone}
          onHold={hold} onRecall={() => setHeldOpen(true)} onHistory={() => setIsSalesHistoryModalOpen(true)} onClear={() => void clear()}>
          <QuickPicks open={picksOpen} onToggle={() => setPicksOpen((v) => { write(PICKS_KEY, String(!v)); return !v; })} kind={pickKind} category={pickCat}
            onKind={(k) => { setPickKind(k); if (!picksOpen) { setPicksOpen(true); write(PICKS_KEY, 'true'); } }} onCategory={setPickCat} tiles={tiles} onAdd={(p) => add(p)} />
        </CartPanel>
        <TenderPanel ref={tender} saveBlocked={saveBlocked} onRefused={onRefused} onDone={() => { undo.current = []; setSel(0); refocus(); }} />
        {gate.card}
      </div>
      {/* Service, printer and today's figures are in the app status bar right below: one place for them. */}
      <PosBottomBar status={null} />
      <PosHelpDialog open={help} onClose={() => { setHelp(false); refocus(); }} />
      <HeldSalesDrawer open={heldOpen} onClose={() => { setHeldOpen(false); refocus(); }} held={heldSales} onRecall={(id) => void recall(id)} />
      <ApprovalDialog open={!!approval} reasons={approval?.reasons ?? []} lines={lines} discountTotal={discountTotal}
        onClose={() => { setApproval(null); refocus(); }} onApproved={(token) => { const r = approval?.retry; setApproval(null); r?.(token); }} />
      <PinLock open={locked} onUnlocked={() => { setLocked(false); refocus(); }} onCancel={() => { setLocked(false); refocus(); }} />
      <SalesHistoryModal />
      <CustomerSelectionModal isOpen={isCustomerModalOpen} onClose={() => { setIsCustomerModalOpen(false); refocus(); }} />
    </div>
  );
}
