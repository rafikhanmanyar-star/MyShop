import React from 'react';

/** A key label (prototype `kbd`). `onBrand` for use on the brand-coloured Complete button. */
export default function Kbd({ children, onBrand = false }: { children: React.ReactNode; onBrand?: boolean }) {
  return (
    <kbd className={`rounded-[5px] px-1.5 py-px font-mono text-micro font-semibold ${onBrand ? 'bg-white/20 text-white' : 'bg-surface-3 text-fg-muted'}`}>
      {children}
    </kbd>
  );
}
