import React, { createContext, useContext, useEffect } from 'react';
import Button from '../../components/ui/Button';
import type { SettingsForm } from './useSettingsForm';
import type { SectionLock } from './useSectionLock';

/** Small building blocks shared by the Settings sections (prototype `.f`, `.in`, `.notice`, footer). */

export interface ActiveFormHandle {
  dirty: boolean;
  saving: boolean;
  submit: () => Promise<boolean>;
  discard: () => void;
}

export const SettingsFormRegistry = createContext<(h: ActiveFormHandle | null) => void>(() => {});

/** Lets SettingsLayout see the section's form (unsaved guard, Ctrl+S). */
export function useRegisterSettingsForm(form: Pick<SettingsForm<unknown>, 'dirty' | 'saving' | 'submit' | 'discard'>) {
  const register = useContext(SettingsFormRegistry);
  const { dirty, saving, submit, discard } = form;
  useEffect(() => {
    register({ dirty, saving, submit, discard });
  }, [register, dirty, saving, submit, discard]);
  useEffect(() => () => register(null), [register]);
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  className = '',
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: React.ReactNode;
  /** Shown instead of the hint, in the danger colour, when the field failed validation or saving. */
  error?: string | null;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-[5px] ${className}`}>
      <label htmlFor={htmlFor} className="text-meta font-medium text-fg-muted">
        {label}
      </label>
      {children}
      {error ? (
        <div role="alert" className="text-caption font-medium text-danger">
          {error}
        </div>
      ) : (
        hint && <div className="text-caption text-fg-subtle">{hint}</div>
      )}
    </div>
  );
}

export const inputClass = 'input';

export function Notice({ tone = 'info', children, className = '' }: { tone?: 'info' | 'warn' | 'ok'; children: React.ReactNode; className?: string }) {
  const t = tone === 'warn' ? 'bg-warning-soft text-warning' : tone === 'ok' ? 'bg-success-soft text-success' : 'bg-info-soft text-info';
  return <div className={`rounded-md px-3 py-2 text-meta ${t} ${className}`}>{children}</div>;
}

/**
 * Plain-language note next to a control that is shown but not usable yet. The owning work package
 * is kept only as `data-owner` (for tests and the WP-10 report); operators never see WP numbers.
 */
export function Unavailable({ owner, children, className = '' }: { owner: string; children: React.ReactNode; className?: string }) {
  return (
    <span data-owner={owner} className={`text-caption text-fg-subtle ${className}`}>
      {children}
    </span>
  );
}

export function CheckRow({
  checked,
  onChange,
  disabled,
  children,
  note,
  owner,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  children: React.ReactNode;
  note?: React.ReactNode;
  /** Work package that makes this control work (kept out of sight; see Unavailable). */
  owner?: string;
}) {
  return (
    <label data-owner={owner} className={`flex items-center gap-2.5 text-xs ${disabled ? 'cursor-not-allowed text-fg-muted' : 'cursor-pointer'}`}>
      <input type="checkbox" className="size-4 accent-[var(--brand)] dark:[color-scheme:dark]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
      {note && <span className="ml-auto shrink-0 whitespace-nowrap text-caption text-fg-subtle">{note}</span>}
    </label>
  );
}

/** Prototype footer: right-aligned Discard / Save changes above a top border; sticky in the pane. */
export function SettingsFooter({ form, extra }: { form: SettingsForm<any>; extra?: React.ReactNode }) {
  return (
    <div className="sticky bottom-0 z-10 -mb-4 mt-5 flex items-center justify-end gap-2.5 border-t border-border bg-bg pb-4 pt-3">
      {extra && <div className="mr-auto text-caption text-fg-subtle">{extra}</div>}
      {form.dirty && <span className="text-caption text-fg-muted">Unsaved changes</span>}
      <Button type="button" variant="secondary" disabled={!form.dirty || form.saving} onClick={form.discard}>
        Discard
      </Button>
      <Button type="button" variant="primary" disabled={!form.dirty || !form.editable} loading={form.saving} onClick={() => void form.submit()}>
        Save changes
      </Button>
    </div>
  );
}

const timeOf = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

/** Who is editing this section and since when (lock fix: shown per section, only to editors). */
export function LockBanner({ lock }: { lock: SectionLock }) {
  if (lock.status === 'blocked' && lock.holder) {
    return (
      <Notice tone="warn" className="mb-3.5 flex flex-wrap items-center gap-2">
        <span>
          <b>{lock.holder.userName}</b> is editing this section (since {timeOf(lock.holder.acquiredAt)}). You can look, but changes are
          paused until they save or leave.
        </span>
        <Button type="button" size="sm" variant="secondary" className="ml-auto" onClick={() => void lock.retry()}>
          Try again
        </Button>
      </Notice>
    );
  }
  if (lock.status === 'offline') {
    return (
      <Notice tone="warn" className="mb-3.5">
        The connection to the shop server was lost. Your changes are kept here; press Save changes again when it is back.
      </Notice>
    );
  }
  if (lock.status === 'idle') {
    return (
      <Notice className="mb-3.5">
        You were away, so this section was freed for others. Your changes are kept; saving takes it back if nobody else is editing.
      </Notice>
    );
  }
  return null;
}

export function SectionHeading({ children }: { children: React.ReactNode }) {
  // Visually hidden: the prototype has no in-pane heading; focus lands here on section change.
  return (
    <h2 tabIndex={-1} data-settings-heading className="sr-only">
      {children}
    </h2>
  );
}

export function LoadState({ form }: { form: Pick<SettingsForm<unknown>, 'loading' | 'loadError' | 'reload'> }) {
  if (form.loading) return <div className="py-8 text-sm text-fg-subtle">Loading…</div>;
  if (form.loadError)
    return (
      <Notice tone="warn" className="flex items-center gap-2">
        {form.loadError}
        <Button size="sm" variant="secondary" className="ml-auto" onClick={() => void form.reload()}>
          Retry
        </Button>
      </Notice>
    );
  return null;
}
