import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { useAuth } from '../../context/AuthContext';
import { hasFeature } from '../../config/edition';
import { correctionsApi, type LegacyRefusal } from '../../services/correctionsApi';
import { fmtDate, fmtDateTime, fmtMoney } from './correctionText';

/** "Purchase bill · PB-87 · Rs 64,800 · 23 Sep" */
export function describeRecord(r: LegacyRefusal): string {
  if (!r.kind) return r.record;
  const label = r.label && r.label.length > 32 ? `${r.label.slice(0, 30)}…` : r.label;
  return [r.kind, label, r.amount != null ? fmtMoney(r.amount).replace(' ', ' ') : '', r.date ? fmtDate(r.date) : ''].filter(Boolean).join(' · ');
}

/** Where to correct each kind of record (the page opens its Correct… dialog). */
export function correctRoute(r: LegacyRefusal): { to: string; label: string } {
  const id = encodeURIComponent(r.entityId);
  switch (r.entity) {
    case 'expense':
      return { to: `/expenses?correct=expense:${id}`, label: 'Correct…' };
    case 'purchase_bill':
    case 'supplier_payment':
      return { to: `/procurement?correct=${r.entity}:${id}`, label: 'Correct…' };
    case 'khata_payment':
    case 'khata_entry':
      return { to: `/khata?correct=${r.entity}:${id}`, label: 'Correct…' };
    default:
      return { to: '/accounting', label: 'Open Accounting' };
  }
}

/**
 * Shown once after an out-of-date screen (loaded before corrections) tried to edit or delete posted records.
 * The server refused each one and changed nothing; some old screens did not say so (the old bulk expense delete
 * showed no message). This lists them for the operator who tried, says the records are unchanged, and points to
 * Correct…. "OK" records that the operator has seen the list.
 */
export default function LegacyRefusalsNotice() {
  const { isAuthenticated, user } = useAuth();
  const [items, setItems] = useState<LegacyRefusal[]>([]);
  const navigate = useNavigate();
  const enabled = isAuthenticated && hasFeature('corrections');

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    correctionsApi
      .legacyRefusals()
      .then((r) => live && setItems(r.refusals ?? []))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [enabled, user?.id]);

  if (items.length === 0) return null;
  const ack = async () => {
    const ids = items.map((i) => i.id);
    setItems([]);
    await correctionsApi.ackLegacyRefusals(ids).catch(() => undefined);
  };
  const open = async (i: LegacyRefusal) => {
    await ack();
    navigate(correctRoute(i).to);
  };

  return (
    <Modal isOpen onClose={() => void ack()} title="Changes not saved from an out-of-date screen" size="md">
      <div className="flex flex-col gap-3 text-meta">
        <p className="text-fg">
          Before this app was updated, a screen tried to change {items.length === 1 ? 'a posted record' : `${items.length} posted records`}. Posted records
          can no longer be edited or deleted, so {items.length === 1 ? 'the change was' : 'these changes were'} <b>not saved</b>.{' '}
          {items.length === 1 ? 'The record is unchanged and still counts' : 'The records are unchanged and still count'} in your books.
        </p>
        <ul aria-label="Changes not saved" className="flex flex-col gap-2">
          {items.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-1 px-3 py-2">
              <span className="min-w-0">
                <b className="block text-fg">
                  {i.action} not saved · {describeRecord(i)}
                </b>
                <span className="text-caption text-fg-subtle">
                  {fmtDateTime(i.at)} · {i.stillRecorded ? 'still recorded, unchanged' : 'no longer listed'}
                </span>
              </span>
              {i.stillRecorded && (
                <Button size="sm" variant="secondary" onClick={() => void open(i)}>
                  {correctRoute(i).label}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="text-fg-muted">To reverse or change one, open it and choose Correct…. The original stays on record with the correction.</p>
        <div className="flex justify-end">
          <Button onClick={() => void ack()}>OK</Button>
        </div>
      </div>
    </Modal>
  );
}
