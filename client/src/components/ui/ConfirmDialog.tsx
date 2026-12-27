import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import Modal from './Modal';
import Button from './Button';

/**
 * ConfirmDialog — promise-based replacement for `window.confirm` (use in files the redesign touches).
 *
 *   const confirm = useConfirm();
 *   if (await confirm({ title: 'Delete draft?', body: 'This cannot be undone.', confirmLabel: 'Delete', tone: 'danger' })) …
 */
export interface ConfirmOptions {
  title: string;
  body?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;
const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    resolver.current?.(false);
    setOptions(opts);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOptions(null);
  };

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Modal
        isOpen={options != null}
        onClose={() => close(false)}
        title={options?.title ?? ''}
        size="sm"
        initialFocusRef={options?.tone === 'danger' ? cancelRef : undefined}
      >
        {options?.body && <div className="text-sm text-fg-muted">{options.body}</div>}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} type="button" variant="secondary" onClick={() => close(false)}>
            {options?.cancelLabel ?? 'Cancel'}
          </Button>
          <Button type="button" variant={options?.tone === 'danger' ? 'danger' : 'primary'} onClick={() => close(true)}>
            {options?.confirmLabel ?? 'Confirm'}
          </Button>
        </div>
      </Modal>
    </ConfirmContext.Provider>
  );
}

/** Falls back to `window.confirm` outside a provider. */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  return ctx ?? (async (o) => window.confirm(o.body && typeof o.body === 'string' ? `${o.title}\n\n${o.body}` : o.title));
}
