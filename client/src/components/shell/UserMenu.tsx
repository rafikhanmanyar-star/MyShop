import React, { useEffect, useId, useRef, useState } from 'react';
import { Keyboard, ListChecks, LogOut, Moon, Sun, UserRoundCog } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useTheme } from '../../context/ThemeContext';
import { editionLabel, hasFeature } from '../../config/edition';

import { LAST_USERNAME_KEY } from './sessionKeys';
import { useShell } from './ShellContext';

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 2);
}

/**
 * Avatar button → menu (Enter/Space/↓ opens, ↑/↓ move, Esc closes): theme, keyboard shortcuts,
 * switch user (signs out, login keeps the username), sign out.
 */
export default function UserMenu() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { setShortcutsOpen } = useShell();
  const onShortcuts = () => setShortcutsOpen(true);
  const onLogout = () => {
    logout();
    navigate('/');
  };
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    itemsRef.current[0]?.focus();
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  if (!user) return null;

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };
  const switchUser = () => {
    try {
      localStorage.setItem(LAST_USERNAME_KEY, user.username ?? '');
    } catch {
      /* ignore */
    }
    close(false);
    onLogout();
  };

  const items: { label: string; icon: React.ReactNode; onSelect: () => void; danger?: boolean }[] = [
    {
      label: theme === 'dark' ? 'Light theme' : 'Dark theme',
      icon: theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />,
      onSelect: () => setTheme(theme === 'dark' ? 'light' : 'dark'),
    },
    { label: 'Keyboard shortcuts', icon: <Keyboard className="size-4" />, onSelect: () => (close(false), onShortcuts()) },
    // Cashiers have no Approvals page in the sidebar: their correction requests and each one's status live here.
    ...(user.role === 'pos_cashier' && hasFeature('corrections')
      ? [{ label: 'My correction requests', icon: <ListChecks className="size-4" />, onSelect: () => (close(false), navigate('/approvals')) }]
      : []),
    { label: 'Switch user', icon: <UserRoundCog className="size-4" />, onSelect: switchUser },
    { label: 'Sign out', icon: <LogOut className="size-4" />, onSelect: () => (close(false), onLogout()), danger: true },
  ];

  const onMenuKey = (e: React.KeyboardEvent, i: number) => {
    const n = items.length;
    if (e.key === 'ArrowDown') itemsRef.current[(i + 1) % n]?.focus();
    else if (e.key === 'ArrowUp') itemsRef.current[(i - 1 + n) % n]?.focus();
    else if (e.key === 'Home') itemsRef.current[0]?.focus();
    else if (e.key === 'End') itemsRef.current[n - 1]?.focus();
    else if (e.key === 'Escape' || e.key === 'Tab') close(e.key === 'Escape');
    else return;
    if (e.key !== 'Tab') e.preventDefault();
  };

  const roleLabel = user.role === 'pos_cashier' ? 'Cashier' : user.role === 'admin' ? 'Owner' : 'Accountant';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${user.name} (${roleLabel}) — account menu`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="flex size-8 items-center justify-center rounded-full bg-gradient-to-br from-primary-600 to-violet-600 text-xs font-semibold text-white"
      >
        {initials(user.name)}
      </button>
      {open && (
        <div id={menuId} role="menu" aria-label="Account" className="absolute right-0 z-50 mt-2 w-60 overflow-hidden rounded-lg border border-border bg-surface-1 p-1 shadow-soft">
          <div className="border-b border-border px-3 py-2">
            <p className="truncate text-sm font-semibold text-fg">{user.name}</p>
            <p className="truncate text-xs text-fg-muted">
              {roleLabel}
              {editionLabel() ? ` · ${editionLabel()}` : ''}
            </p>
          </div>
          {items.map((item, i) => (
            <button
              key={item.label}
              ref={(el) => {
                itemsRef.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={item.onSelect}
              onKeyDown={(e) => onMenuKey(e, i)}
              className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm ${
                item.danger ? 'text-danger hover:bg-danger-soft' : 'text-fg hover:bg-surface-3'
              } focus-visible:bg-surface-3`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
