/**
 * WP-08 Option B: the bottom key bar (every shortcut + status), the keys dialog (?) and the held-sales drawer (F9).
 */
import React, { useRef } from 'react';
import Drawer from '../../../ui/Drawer';
import Modal from '../../../ui/Modal';
import Button from '../../../ui/Button';
import type { POSHeldSale } from '../../../../types/pos';
import { m2 } from './posFormat';
import Kbd from './Kbd';

export const KEY_MAP: [string, string][] = [
  ['F1', 'Focus search'], ['Enter', 'Add top match'], ['3* then scan', 'Quantity prefix'], ['↑ ↓', 'Select line'],
  ['+ −', 'Change quantity'], ['*', 'Set quantity'], ['/', 'Override price (approval if switched on)'], ['Del', 'Remove line'],
  ['Ctrl Z', 'Undo last line change'], ['F4 / F9', 'Hold / recall'], ['F5', 'Discount'], ['F6', 'Customer'], ['F8', 'On khata'],
  ['F10', 'Cash'], ['F3', 'Online'], ['F11', 'Clear cart'], ['F12', 'Complete & print'], ['Ctrl H', 'Sales history'],
  ['Ctrl G', 'Quick picks'], ['Ctrl L', 'Switch cashier (PIN)'], ['Esc', 'Back / clear'], ['?', 'This list'],
];

export function PosBottomBar({ status }: { status: React.ReactNode }) {
  const keys: [string, string][] = [['F1', 'Search'], ['F3', 'Online'], ['F4', 'Hold'], ['F5', 'Disc'], ['F6', 'Customer'], ['F8', 'Khata'], ['F9', 'Recall'], ['F10', 'Cash'], ['F11', 'Clear'], ['F12', 'Complete'], ['Ctrl G', 'Picks'], ['?', 'Keys']];
  return (
    <div className="flex flex-wrap items-center gap-1 rounded-xl border border-border bg-surface-1 px-2.5 py-1.5 text-caption shadow-sm" data-testid="pos-bottom">
      {keys.map(([k, l]) => <span key={k} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 font-semibold text-fg-muted"><Kbd>{k}</Kbd>{l}</span>)}
      <div className="ml-auto flex items-center gap-3.5 text-fg-subtle">{status}</div>
    </div>
  );
}

export function PosHelpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal isOpen={open} onClose={onClose} title="Keyboard" size="lg">
      <div className="grid grid-cols-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2" data-testid="pos-help">
        {KEY_MAP.map(([k, l]) => <div key={k} className="flex justify-between border-b border-border py-1.5"><span>{l}</span><Kbd>{k}</Kbd></div>)}
      </div>
      <div className="mt-3 text-right"><Button variant="primary" onClick={onClose}>Close <Kbd onBrand>Esc</Kbd></Button></div>
    </Modal>
  );
}

export function HeldSalesDrawer({ open, onClose, held, onRecall }: { open: boolean; onClose: () => void; held: POSHeldSale[]; onRecall: (id: string) => void }) {
  const first = useRef<HTMLButtonElement>(null);
  return (
    <Drawer open={open} onClose={onClose} title={`Held sales (${held.length})`} initialFocusRef={first}>
      <div className="grid gap-2" data-testid="pos-held">
        {held.length ? held.map((h) => {
          const total = h.cart.reduce((a, l) => a + l.unitPrice * l.quantity - l.discountAmount + l.taxAmount, 0);
          return (
            <button key={h.id} ref={h === held[0] ? first : undefined} type="button" onClick={() => onRecall(h.id)} className="flex items-center justify-between rounded-xl border border-border px-3.5 py-2.5 text-left hover:border-brand">
              <span><b>{h.reference || 'Held sale'}</b><span className="block text-caption text-fg-subtle">{h.cart.length} lines · {new Date((h as any).heldAt ?? (h as any).createdAt ?? Date.now()).toLocaleTimeString()}</span></span>
              <span className="font-mono font-bold">{m2(total)}</span>
            </button>
          );
        }) : <p className="text-sm text-fg-muted">No held sales.</p>}
        <p className="text-caption text-fg-subtle">Held carts keep the prices they had when held.</p>
      </div>
    </Drawer>
  );
}
