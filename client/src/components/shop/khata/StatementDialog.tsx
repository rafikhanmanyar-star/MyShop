import React, { useMemo, useState } from 'react';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import Chip from '../../ui/Chip';
import type { KhataLedgerEntry } from '../../../services/shopApi';
import { printDocument, printWithDialog } from '../../../services/printer/printDocument';
import { showAppToast } from '../../../utils/appToast';
import { money } from './khataModel';
import { buildStatement, statementHtml } from './statement';

/** Print statement: date range → opening balance, entries, closing balance, on A4 or an 80 mm slip. */
export default function StatementDialog({
  open,
  onClose,
  customerName,
  phone,
  ledger,
}: {
  open: boolean;
  onClose: () => void;
  customerName: string;
  phone: string | null;
  ledger: KhataLedgerEntry[];
}) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [paper, setPaper] = useState<'a4' | '80mm'>('80mm');
  const [printing, setPrinting] = useState(false);
  const statement = useMemo(() => buildStatement(ledger, from || null, to || null), [ledger, from, to]);

  const print = async () => {
    setPrinting(true);
    try {
      const html = statementHtml({ customerName, phone, statement, paper });
      // 80 mm goes to the receipt printer (silent in the desktop app); A4 always through the print dialog.
      const outcome = paper === '80mm' ? await printDocument(html) : await printWithDialog(html);
      if (outcome.ok || outcome.needsConfirm) {
        onClose();
        if (outcome.ok && !outcome.needsConfirm) showAppToast('Statement sent to the printer', 'success');
      } else {
        showAppToast(outcome.reason || 'The statement was not printed', 'error');
      }
    } finally {
      setPrinting(false);
    }
  };

  return (
    <Modal reportView isOpen={open} onClose={() => !printing && onClose()} title={`Statement · ${customerName}`} size="md">
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">From<input type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="flex flex-col gap-1 text-meta font-medium text-fg-muted">To<input type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
        <div className="flex items-center gap-2 text-meta text-fg-muted">
          Paper
          <Chip selected={paper === '80mm'} onToggle={() => setPaper('80mm')}>80 mm</Chip>
          <Chip selected={paper === 'a4'} onToggle={() => setPaper('a4')}>A4</Chip>
        </div>
        <dl className="grid grid-cols-3 gap-2 rounded-md border border-border bg-surface-2 p-3 text-sm" data-testid="statement-totals">
          <div><dt className="text-caption text-fg-muted">Opening</dt><dd className="num font-semibold text-fg">{money(statement.opening)}</dd></div>
          <div><dt className="text-caption text-fg-muted">Entries</dt><dd className="num font-semibold text-fg">{statement.lines.length}</dd></div>
          <div><dt className="text-caption text-fg-muted">Closing</dt><dd className="num font-semibold text-fg">{money(statement.closing)}</dd></div>
        </dl>
        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button variant="secondary" onClick={onClose} disabled={printing}>Cancel</Button>
          <Button onClick={() => void print()} loading={printing}>Print</Button>
        </div>
      </div>
    </Modal>
  );
}
