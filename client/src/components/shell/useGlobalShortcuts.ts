import { useEffect } from 'react';

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/**
 * Global keys: Ctrl/⌘+K palette (works while typing), `?` shortcuts (not while typing),
 * Ctrl+B sidebar, F1 → POS when not already there (the POS page owns F1 itself). Ignored while a keyboard-owning
 * dialog is open (`isBlocked`) or any other modal dialog has focus.
 */
export function useGlobalShortcuts(opts: {
  isBlocked: () => boolean;
  onPalette: () => void;
  onShortcuts: () => void;
  onGoToPos?: () => void;
  /** Ctrl+B — collapse / expand the sidebar. */
  onToggleSidebar?: () => void;
  isPos: boolean;
  enabled: boolean;
}) {
  const { isBlocked, onPalette, onShortcuts, onGoToPos, onToggleSidebar, isPos, enabled } = opts;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isBlocked()) return;
      const inDialog = !!(document.activeElement as HTMLElement | null)?.closest?.('[role="dialog"]');
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        if (inDialog) return;
        e.preventDefault();
        onPalette();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'b' && onToggleSidebar && !inDialog) {
        e.preventDefault();
        onToggleSidebar();
        return;
      }
      if (inDialog || isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '?') {
        e.preventDefault();
        onShortcuts();
      } else if (e.key === 'F1' && !isPos && onGoToPos) {
        e.preventDefault();
        onGoToPos();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, isBlocked, onPalette, onShortcuts, onGoToPos, onToggleSidebar, isPos]);
}
