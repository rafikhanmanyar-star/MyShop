import React, { useEffect, useState } from 'react';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import { Field, Notice } from './SettingsKit';

/** Destructive action that needs the shop name typed exactly (brief §5.13 DangerZone). */
export default function DangerConfirm({
  open,
  title,
  warning,
  shopName,
  confirmLabel,
  busy,
  onCancel,
  onConfirm,
  children,
}: {
  open: boolean;
  title: string;
  warning: React.ReactNode;
  shopName: string;
  confirmLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children?: React.ReactNode;
}) {
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (open) setTyped('');
  }, [open]);
  const matches = !!shopName && typed.trim() === shopName.trim();
  return (
    <Modal isOpen={open} onClose={() => !busy && onCancel()} title={title} size="md">
      <div className="grid gap-3.5">
        <Notice tone="warn">{warning}</Notice>
        {children}
        <Field label="Type the shop name to confirm" htmlFor="danger-confirm-name" hint={shopName ? `Shop name: ${shopName}` : 'Set the shop name in Shop profile first.'}>
          <input id="danger-confirm-name" className="input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="danger" disabled={!matches} loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
