import { useCallback, useEffect, useRef, useState } from 'react';
import type { SectionLock } from './useSectionLock';

export interface SettingsForm<T> {
  value: T | null;
  loading: boolean;
  saving: boolean;
  loadError: string | null;
  dirty: boolean;
  /** False while another user holds the section lock, or the role cannot edit. */
  editable: boolean;
  update: (patch: Partial<T> | ((prev: T) => T)) => void;
  discard: () => void;
  submit: () => Promise<boolean>;
  reload: () => Promise<void>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Load → edit → Save/Discard for one Settings section. The first change takes the section lock;
 * if another user holds it the change is undone and the lock banner explains why. Saving or
 * discarding releases the lock. `save` returns the stored value (or nothing to keep the edit).
 */
export function useSettingsForm<T>(opts: {
  load: () => Promise<T>;
  save: (next: T, prev: T) => Promise<T | void>;
  lock?: SectionLock;
  canEdit: boolean;
  validate?: (v: T) => string | null;
  onSaved?: () => void;
  onError?: (message: string) => void;
}): SettingsForm<T> {
  const { load, save, lock, canEdit, validate, onSaved, onError } = opts;
  const [initial, setInitial] = useState<T | null>(null);
  const [value, setValue] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const initialRef = useRef<T | null>(null);
  initialRef.current = initial;
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const v = await loadRef.current();
      setInitial(v);
      setValue(v);
    } catch (e: any) {
      setLoadError(e?.message || 'Could not load these settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const blocked = lock?.status === 'blocked';
  const editable = canEdit && !blocked && !loading && !loadError;
  const dirty = value != null && initial != null && !same(value, initial);

  const update = useCallback(
    (patch: Partial<T> | ((prev: T) => T)) => {
      if (!canEdit) return;
      let before: T | null = null;
      setValue((prev) => {
        before = prev;
        return prev == null ? prev : typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
      });
      if (lock && lock.status !== 'held') {
        void lock.acquire().then((ok) => {
          // Someone else is editing: undo only this change; earlier unsaved edits stay.
          if (!ok) setValue(before);
        });
      }
    },
    [canEdit, lock]
  );

  const discard = useCallback(() => {
    setValue(initialRef.current);
    lock?.release();
  }, [lock]);

  const submit = useCallback(async () => {
    if (value == null || initial == null || !dirty || saving) return false;
    const problem = validate?.(value);
    if (problem) {
      onError?.(problem);
      return false;
    }
    setSaving(true);
    try {
      // Re-check the lock: it may have lapsed while offline or idle, or someone else may hold it now.
      if (lock && !(await lock.acquire())) {
        onError?.('Someone else is editing this section, so nothing was saved. Your changes are still here.');
        return false;
      }
      const stored = await save(value, initial);
      const next = (stored ?? value) as T;
      setInitial(next);
      setValue(next);
      lock?.release();
      onSaved?.();
      return true;
    } catch (e: any) {
      onError?.(e?.message || e?.error || 'Could not save');
      return false;
    } finally {
      setSaving(false);
    }
  }, [value, initial, dirty, saving, validate, save, lock, onSaved, onError]);

  return { value, loading, saving, loadError, dirty, editable, update, discard, submit, reload };
}
