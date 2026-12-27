import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { CornerDownLeft, Search } from 'lucide-react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { filterCommands, pushRecent, readRecent, type PaletteCommand } from './commands';
import { confirmLeave } from '../../pages/settings/leaveGuard';

/**
 * Ctrl+K command palette: combobox + listbox. ↑/↓ (Home/End) move, Enter runs, Esc closes and
 * focus returns to the opener. Commands come from `buildCommands` (already role/edition filtered).
 */
export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
  userId?: string;
}

export default function CommandPalette({ open, onClose, commands, userId }: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  useFocusTrap(panelRef, open, inputRef);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
    }
  }, [open]);

  const results = useMemo(() => {
    const filtered = filterCommands(commands, query);
    if (query.trim()) return filtered;
    const recentIds = readRecent(userId);
    const recent = recentIds
      .map((id) => commands.find((c) => c.id === id))
      .filter((c): c is PaletteCommand => !!c)
      .map((c) => ({ ...c, group: 'Recent' as const }));
    return [...recent, ...filtered.filter((c) => !recentIds.includes(c.id))];
  }, [commands, query, userId, open]);

  // Esc closes even before focus has reached the input.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    document.getElementById(`${listId}-opt-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, listId]);

  if (!open) return null;

  const run = (cmd: PaletteCommand) => {
    pushRecent(userId, cmd.id);
    onClose();
    const to = cmd.action ? `${cmd.path}?action=${encodeURIComponent(cmd.action)}` : cmd.path;
    // Settings may hold unsaved changes: it asks before the palette navigates away.
    void confirmLeave().then((ok) => ok && navigate(to));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') setActive((i) => Math.min(results.length - 1, i + 1));
    else if (e.key === 'ArrowUp') setActive((i) => Math.max(0, i - 1));
    else if (e.key === 'Home') setActive(0);
    else if (e.key === 'End') setActive(results.length - 1);
    else if (e.key === 'Enter') {
      if (results[active]) run(results[active]);
    } else if (e.key === 'Escape') onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  let lastGroup = '';
  return createPortal(
    <div className="fixed inset-0 z-[10001] flex items-start justify-center bg-[var(--scrim)] px-4 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label="Command palette" className="w-full max-w-xl overflow-hidden rounded-xl border border-border bg-surface-1 text-fg shadow-soft">
        <div className="flex items-center gap-3 border-b border-border px-4">
          <Search aria-hidden className="size-4 text-fg-subtle" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[active] ? `${listId}-opt-${active}` : undefined}
            aria-autocomplete="list"
            aria-label="Search pages and actions"
            placeholder="Search pages and actions…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            className="h-12 min-w-0 flex-1 border-0 bg-transparent p-0 text-base text-fg shadow-none outline-none ring-0 placeholder:text-fg-subtle focus:border-0 focus:shadow-none focus:ring-0"
          />
          <kbd>Esc</kbd>
        </div>
        <ul id={listId} role="listbox" aria-label="Results" className="max-h-[50vh] overflow-y-auto p-2">
          {results.length === 0 && <li className="px-3 py-6 text-center text-sm text-fg-muted">No matches</li>}
          {results.map((cmd, i) => {
            const header = cmd.group !== lastGroup ? cmd.group : null;
            lastGroup = cmd.group;
            return (
              <React.Fragment key={`${cmd.group}-${cmd.id}`}>
                {header && (
                  <li role="presentation" className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-fg-subtle">
                    {header}
                  </li>
                )}
                <li
                  id={`${listId}-opt-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseMove={() => setActive(i)}
                  onClick={() => run(cmd)}
                  className={`flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-sm ${
                    i === active ? 'bg-brand-soft text-brand-soft-fg' : 'text-fg'
                  }`}
                >
                  <span className="truncate font-medium">{cmd.label}</span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-fg-muted">
                    {cmd.hint}
                    {i === active && <CornerDownLeft aria-hidden className="size-3.5" />}
                  </span>
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body
  );
}
