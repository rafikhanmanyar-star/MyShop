import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/**
 * Shell state shared by the top bar, status bar, palette and pages:
 *  - palette / shortcuts dialog open state,
 *  - shortcut blockers: a dialog that owns the keyboard (POS tender, checkout) calls
 *    `useShortcutBlocker(active)` and Ctrl+K / `?` are ignored while it is open,
 *  - shell commands: the palette navigates to `path?action=x`; the page reacts via `useShellAction`.
 */
interface ShellContextValue {
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  isBlocked: () => boolean;
  addBlocker: () => () => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

export function ShellProvider({ children }: { children: React.ReactNode }) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const blockers = useRef(0);
  const addBlocker = useCallback(() => {
    blockers.current += 1;
    return () => {
      blockers.current = Math.max(0, blockers.current - 1);
    };
  }, []);
  const isBlocked = useCallback(() => blockers.current > 0, []);
  const value = useMemo(
    () => ({ paletteOpen, setPaletteOpen, shortcutsOpen, setShortcutsOpen, isBlocked, addBlocker }),
    [paletteOpen, shortcutsOpen, isBlocked, addBlocker]
  );
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error('useShell must be used within ShellProvider');
  return ctx;
}

/** Keyboard-owning dialogs call this so global shortcuts stay out of their way. No-op outside the shell. */
export function useShortcutBlocker(active: boolean) {
  const ctx = useContext(ShellContext);
  useEffect(() => {
    if (!active || !ctx) return;
    return ctx.addBlocker();
  }, [active, ctx]);
}

export const SHELL_COMMAND_EVENT = 'shell:command';

/**
 * Runs `handler` when the palette asks this page for `action` — either on arrival via `?action=`
 * (the param is removed afterwards) or while already on the page (window event).
 */
export function useShellAction(action: string, handler: () => void) {
  const location = useLocation();
  const navigate = useNavigate();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('action') !== action) return;
    params.delete('action');
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : '' }, { replace: true });
    handlerRef.current();
  }, [action, location.pathname, location.search, navigate]);

  useEffect(() => {
    const onCommand = (e: Event) => {
      if ((e as CustomEvent<{ action?: string }>).detail?.action === action) handlerRef.current();
    };
    window.addEventListener(SHELL_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(SHELL_COMMAND_EVENT, onCommand);
  }, [action]);
}
