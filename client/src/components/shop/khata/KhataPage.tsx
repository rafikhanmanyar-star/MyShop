/**
 * Khata — customer credit ledger (brief §5.3; prototype PAGES.khata). Summary tiles that filter; split view with the
 * customer list (search /, ↑/↓, filters, sort) and the selected customer's ledger (type badges, running balance,
 * Correct… per entry); Receive payment (R, or "Receive khata payment" in the command palette); statement A4 / 80 mm;
 * Copy WhatsApp; reminders list. Postings are unchanged: payments go through khataApi.receivePayment.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import PageLayout from '../../ui/PageLayout';
import Button from '../../ui/Button';
import CorrectionDialog from '../../corrections/CorrectionDialog';
import { useShellAction } from '../../shell/ShellContext';
import { CORRECTIONS_CHANGED_EVENT } from '../../../services/correctionsApi';
import { shopApi, type KhataLedgerEntry, type ShopBankAccount } from '../../../services/shopApi';
import KhataPaymentCorrectionForm, { type KhataPaymentCorrection } from './KhataPaymentCorrectionForm';
import { buildCustomerRows, collectedToday, dueForReminder, filterAndSort, type ListFilter, type ListSort } from './khataModel';
import { useKhataData } from './useKhataData';
import KhataSummaryBar from './KhataSummaryBar';
import CustomerList from './CustomerList';
import CustomerLedgerPanel from './CustomerLedgerPanel';
import ReceivePaymentDialog, { type ReceiveRequest } from './ReceivePaymentDialog';
import AddCustomerDialog from './AddCustomerDialog';
import StatementDialog from './StatementDialog';
import RemindersDialog from './RemindersDialog';
import type { CorrectTarget } from './LedgerTable';

type Correction = CorrectTarget & { edited?: KhataPaymentCorrection; reason?: string };

const typingIn = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
};

function KhataPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<ListFilter>('all');
  const [sort, setSort] = useState<ListSort>('balance');
  const [receive, setReceive] = useState<ReceiveRequest | null>(null);
  const [adding, setAdding] = useState(false);
  const [statementOpen, setStatementOpen] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const [correction, setCorrection] = useState<Correction | null>(null);
  const [correctingPayment, setCorrectingPayment] = useState<{ id: string; reason: string; rows: KhataLedgerEntry[] } | null>(null);
  const [depositAccounts, setDepositAccounts] = useState<ShopBankAccount[]>([]);
  const data = useKhataData(selectedId);

  const rows = useMemo(() => buildCustomerRows(data.summary, data.contacts, data.allLedger), [data.summary, data.contacts, data.allLedger]);
  const shown = useMemo(() => filterAndSort(rows, filter, sort, q), [rows, filter, sort, q]);
  const reminders = useMemo(() => dueForReminder(rows), [rows]);
  const collected = useMemo(() => collectedToday(data.allLedger), [data.allLedger]);
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const balanceOf = useCallback((id: string) => rows.find((r) => r.id === id)?.balance ?? 0, [rows]);

  useEffect(() => {
    shopApi.getBankAccounts(true).then((a) => setDepositAccounts(Array.isArray(a) ? a : [])).catch(() => setDepositAccounts([]));
  }, []);

  // Deep link from POS / elsewhere: { customerId } in the route state.
  useEffect(() => {
    const st = location.state as { customerId?: string } | undefined;
    if (st?.customerId) setSelectedId(st.customerId);
  }, [location.state]);

  // First customer of the list when nothing is chosen yet (as in the split view of the prototype).
  useEffect(() => {
    if (!selectedId && !data.loading && shown.length && window.matchMedia?.('(min-width: 1024px)').matches) setSelectedId(shown[0].id);
  }, [selectedId, data.loading, shown]);

  // Deep link from Accounting ("Open source document"), and refresh after any correction elsewhere.
  useEffect(() => {
    const c = new URLSearchParams(location.search).get('correct');
    if (!c) return;
    const [entity, id] = c.split(':');
    if ((entity === 'khata_payment' || entity === 'khata_entry') && id) setCorrection({ entity, id, action: 'reverse' });
    navigate({ pathname: location.pathname }, { replace: true });
  }, [location.search, location.pathname, navigate]);
  const { refresh } = data;
  useEffect(() => {
    const onChanged = () => void refresh();
    window.addEventListener(CORRECTIONS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CORRECTIONS_CHANGED_EVENT, onChanged);
  }, [refresh]);

  const openReceive = useCallback((debit?: KhataLedgerEntry) => {
    const cid = debit?.customer_id ?? selectedId;
    setReceive({ customerId: cid, locked: !!cid, debit });
  }, [selectedId]);
  useShellAction('receive', () => openReceive());

  const anyDialog = !!(receive || adding || statementOpen || remindersOpen || correction || correctingPayment);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (anyDialog || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target) || document.querySelector('[role="dialog"]')) return;
      if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        openReceive();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [anyDialog, openReceive]);

  const findRow = (id: string) => data.ledger.find((r) => r.id === id) ?? data.allLedger.find((r) => r.id === id);

  return (
    <PageLayout
      subtitle="Who owes you, how much, and since when."
      actions={
        <>
          <Button variant="secondary" onClick={() => setRemindersOpen(true)}>Due for reminder{reminders.length ? ` (${reminders.length})` : ''}</Button>
          <Button kbd="R" onClick={() => openReceive()}>Receive payment</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {data.error && <div role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-sm text-danger">{data.error}</div>}
        <KhataSummaryBar rows={rows} collected={collected} filter={filter} onFilter={setFilter} onReminders={() => setRemindersOpen(true)} reminderCount={reminders.length} />
        <div className="flex min-h-[calc(100dvh-17rem)] flex-col overflow-hidden rounded-[14px] border border-border lg:flex-row">
          {data.loading ? (
            <p className="flex-1 p-10 text-center text-sm text-fg-muted">Loading khata…</p>
          ) : (
            <>
              <CustomerList rows={shown} selectedId={selectedId} onSelect={setSelectedId} q={q} onQ={setQ} filter={filter} onFilter={setFilter} sort={sort} onSort={setSort} onNew={() => setAdding(true)} searchRef={searchRef} />
              <CustomerLedgerPanel
                customer={selected}
                ledger={data.ledger}
                balance={data.balance?.balance ?? null}
                onReceive={openReceive}
                onCorrect={(t) => setCorrection(t)}
                onOpenSale={(invoice) => navigate('/pos', { state: { openSaleInvoice: invoice } })}
                onPrintStatement={() => setStatementOpen(true)}
              />
            </>
          )}
        </div>
      </div>

      <ReceivePaymentDialog request={receive} contacts={data.contacts} depositAccounts={depositAccounts} balanceOf={balanceOf} onClose={() => setReceive(null)} onDone={refresh} />
      <AddCustomerDialog open={adding} onClose={() => setAdding(false)} onCreated={async (id) => { await refresh(); setSelectedId(id); }} />
      {selected && <StatementDialog open={statementOpen} onClose={() => setStatementOpen(false)} customerName={selected.name} phone={selected.phone} ledger={data.ledger} />}
      <RemindersDialog open={remindersOpen} onClose={() => setRemindersOpen(false)} rows={reminders} onOpen={setSelectedId} />

      {correction && (
        <CorrectionDialog
          open
          entity={correction.entity}
          id={correction.id}
          initialAction={correction.action}
          edited={correction.edited}
          initialReason={correction.reason}
          onContinueEdit={(reason) => {
            const row = findRow(correction.id);
            if (!row) return;
            const pool = data.ledger.some((r) => r.id === row.id) ? data.ledger : data.allLedger;
            const group = pool.filter(
              (r) =>
                r.type === 'credit' && !r.order_id && !r.correction_status &&
                (row.payment_group_id ? r.payment_group_id === row.payment_group_id : r.created_at === row.created_at && r.note === row.note)
            );
            setCorrectingPayment({ id: correction.id, reason, rows: group.length ? group : [row] });
          }}
          onClose={() => setCorrection(null)}
          onDone={() => void refresh()}
        />
      )}
      {correctingPayment && (
        <KhataPaymentCorrectionForm
          rows={correctingPayment.rows}
          depositAccounts={depositAccounts}
          onCancel={() => setCorrectingPayment(null)}
          onContinue={(edited) => {
            setCorrection({ entity: 'khata_payment', id: correctingPayment.id, action: 'edit', edited, reason: correctingPayment.reason });
            setCorrectingPayment(null);
          }}
        />
      )}
    </PageLayout>
  );
}

export default React.memo(KhataPage);
