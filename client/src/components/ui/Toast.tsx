import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';

/**
 * Toast — short, non-blocking confirmation. Wrap the app in <ToastProvider>, then:
 *
 *   const toast = useToast();
 *   toast.success('Expense saved');   toast.error('Could not save');   toast.info('Copied');
 *
 * Replaces `alert()` in files the redesign touches (errors that need a decision use ConfirmDialog).
 */
type ToastTone = 'success' | 'error' | 'info';
interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
}
interface ToastApi {
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);


export function ToastProvider({ children, durationMs = 1800 }: { children: React.ReactNode; durationMs?: number }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (tone: ToastTone, message: string) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, tone, message }]);
      window.setTimeout(() => dismiss(id), tone === 'error' ? durationMs * 2 : durationMs);
    },
    [dismiss, durationMs]
  );
  const api = useMemo<ToastApi>(
    () => ({ success: (m) => push('success', m), error: (m) => push('error', m), info: (m) => push('info', m) }),
    [push]
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* prototype v11 .toast: bottom 40 px, centred, inverted, 12 px radius */}
      <div className="pointer-events-none fixed inset-x-0 bottom-10 z-[10000] flex flex-col items-center gap-2 px-4">
        {items.map((t) => (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            className="pointer-events-auto flex max-w-md items-center gap-3 rounded-[12px] bg-fg px-[18px] py-2.5 text-sm text-surface-1 shadow-soft"
          >
            <span className="min-w-0 flex-1">{t.message}</span>
            <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss" className="rounded-sm p-0.5 opacity-60 hover:opacity-100">
              <X className="size-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Falls back to `alert()` outside a provider so it can never silently drop a message. */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  return (
    ctx ?? {
      success: (m) => window.alert(m),
      error: (m) => window.alert(m),
      info: (m) => window.alert(m),
    }
  );
}
