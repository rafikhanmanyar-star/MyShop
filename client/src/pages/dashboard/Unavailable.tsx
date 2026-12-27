import React from 'react';

/**
 * Shown where the prototype has something that is not built yet ("Not available yet: …").
 * `owner` is kept as a hidden data attribute so the work can be traced; it is never shown.
 * Same pattern as pages/settings/SettingsKit `Unavailable` (copied so the dashboard does not
 * depend on the settings module).
 */
export function Unavailable({ owner, children, className = '' }: { owner: string; children: React.ReactNode; className?: string }) {
  return (
    <span data-owner={owner} className={`text-caption text-fg-subtle ${className}`}>
      {children}
    </span>
  );
}
