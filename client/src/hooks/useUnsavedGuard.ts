import { useCallback, useRef } from 'react';
import { useConfirm } from '../components/ui/ConfirmDialog';

/**
 * UAT25 MD-06: one shared guard for forms with typed, unsaved data. Wrap every way a form can be dismissed
 * (Escape, X, outside click, Cancel, recall, navigation) in `guard(close)`:
 * - nothing typed (or already saved): closes at once, as before;
 * - unsaved edits: asks "Discard changes?"; Keep editing leaves every field as it is, Discard closes (the form resets
 *   itself on its next open, as it does today).
 * Pass `dirty` from the form's own state; a failed submit keeps the form open with its fields, so it stays dirty.
 */
export function useUnsavedGuard(dirty: boolean) {
  const confirm = useConfirm();
  const asking = useRef(false);
  const guard = useCallback(async (close: () => void) => {
    if (!dirty) return close();
    if (asking.current) return;
    asking.current = true;
    try {
      const discard = await confirm({
        title: 'Discard changes?',
        body: 'What you typed in this form has not been saved.',
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
        tone: 'danger',
      });
      if (discard) close();
    } finally {
      asking.current = false;
    }
  }, [dirty, confirm]);
  return guard;
}
