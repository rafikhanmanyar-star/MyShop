import { useEffect, type RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

export function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute('inert') && el.getAttribute('aria-hidden') !== 'true'
  );
}

/**
 * Keeps Tab / Shift+Tab inside `ref` while `active`, moves focus in on open (unless something
 * inside already has it, e.g. an `autoFocus` field) and gives it back to the opener on close.
 */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  initialFocus?: RefObject<HTMLElement | null>
) {
  useEffect(() => {
    if (!active) return;
    const root = ref.current;
    if (!root) return;
    const opener = document.activeElement as HTMLElement | null;

    let placed: HTMLElement | null = null;
    const raf = requestAnimationFrame(() => {
      if (root.contains(document.activeElement)) return;
      const items = focusableIn(root);
      // Forms: start in the first field rather than on the header's close button.
      const firstField = items.find((el) => el.matches('input, select, textarea'));
      const target = initialFocus?.current ?? firstField ?? items[0] ?? root;
      if (target === root && !root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1');
      target.focus();
      placed = target;
    });
    // Content that renders after data loads: move to the first field once it exists, but only if
    // focus is still where we put it (never steal focus the user moved).
    const late = [120, 400].map((ms) =>
      window.setTimeout(() => {
        if (initialFocus?.current || !placed || document.activeElement !== placed) return;
        if (placed.matches('input, select, textarea')) return;
        const field = focusableIn(root).find((el) => el.matches('input, select, textarea'));
        if (field) {
          field.focus();
          placed = field;
        }
      }, ms)
    );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = focusableIn(root);
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (e.shiftKey && (current === first || !root.contains(current))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (current === last || !root.contains(current))) {
        e.preventDefault();
        first.focus();
      }
    };
    root.addEventListener('keydown', onKeyDown);

    return () => {
      cancelAnimationFrame(raf);
      late.forEach((t) => window.clearTimeout(t));
      root.removeEventListener('keydown', onKeyDown);
      if (opener && document.contains(opener)) opener.focus({preventScroll:true});
    };
  }, [active, ref, initialFocus]);
}
