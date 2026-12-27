import React from 'react';
import Badge from '../../../../components/ui/Badge';
import { describeFailure, type Figure } from '../../../../services/fullBackup';
import { Field, Notice } from '../../SettingsKit';

export const MIN_PASSPHRASE = 10;

export const when = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
export const megabytes = (b: number) => (b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(2)} GB`);

/** Amounts arrive as exact decimal text; show them with separators and at most the digits that matter. */
export function formatFigure(f: Pick<Figure, 'value' | 'unit'>): string {
  const v = f.value;
  if (typeof v === 'string' && (f.unit === 'text' || v === '' || Number.isNaN(Number(v)))) return v || '—';
  const n = Number(v);
  if (f.unit === 'money') return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (f.unit === 'qty') return n.toLocaleString(undefined, { maximumFractionDigits: 3 });
  return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
}

/** Four ways a file can fail to open, four different headlines; anything else shows the server's own words. */
export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  const d = describeFailure(error);
  const findings: { message: string }[] = (error as any)?.data?.findings ?? [];
  return (
    <Notice tone="warn" className="grid gap-1" >
      <b role="alert">{d.title}</b>
      <span>{d.text}</span>
      {findings.length > 0 && <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-4">{findings.slice(0, 12).map((f, i) => <li key={i}>{f.message}</li>)}</ul>}
    </Notice>
  );
}

/** The passphrase lives in the field's own state only: it is never written anywhere and is cleared by the owner of the state. */
export function PassphraseField({ id, label, value, onChange, hint, autoComplete = 'off', error }: { id: string; label: string; value: string; onChange: (v: string) => void; hint?: React.ReactNode; autoComplete?: string; error?: string | null }) {
  return (
    <Field label={label} htmlFor={id} hint={hint} error={error}>
      <input id={id} type="password" className="input" autoComplete={autoComplete} spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

export function Progress({ step }: { step: string }) {
  return (
    <div className="flex items-center gap-2 text-sm" role="status" aria-live="polite" data-testid="fb-progress">
      <span className="inline-block size-3 animate-spin rounded-full border-2 border-brand border-t-transparent" aria-hidden />
      <span>{step || 'Working…'}</span>
    </div>
  );
}

/** Not a fault of the restore: something the OLD shop's data already contained. Always carries this label. */
export const SourceAnomalyBadge = () => <Badge tone="warn" className="whitespace-nowrap">SOURCE DATA ANOMALY</Badge>;
/** A difference between the backup and the restored shop that nothing explains. Must never appear. */
export const RestoreDefectBadge = () => <Badge tone="bad" className="whitespace-nowrap">RESTORE DEFECT</Badge>;
