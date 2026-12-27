import React, { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { shopApi, type OrganizationProfile } from '../../services/shopApi';
import { EDITION, MODE } from '../../config/edition';
import type { ResolvedNavSection } from './navConfig';

/** Prototype v11 `.side .logo .s` line: edition name + where this PC sits. */
function editionLine(org: OrganizationProfile | null): string {
  if (EDITION === 'simple') return 'Simple POS';
  if (EDITION === 'network') return `Shop Network · ${MODE === 'network-terminal' ? 'Counter' : 'Main PC'}`;
  const branch = org?.branch_name?.trim();
  return branch ? `MyShop Cloud · ${branch}` : 'MyShop Cloud';
}

const EDITION_SHORT = { simple: 'Simple', network: 'Network', cloud: 'Cloud' } as const;

export function roleLabel(role: string | undefined): string {
  return role === 'pos_cashier' ? 'Cashier' : role === 'admin' ? 'Owner' : 'Accountant';
}

/**
 * Sidebar — prototype v11 "Modern" (`.theme-modern .side`): 224 / 64 px, light surface, pill items
 * with letter chips, section labels, footer `v… · Edition` / `Role · Name`. Collapsed (POS) keeps
 * only the mark and the chips. The "M" mark toggles collapse (brief §4.1: the choice is remembered).
 */
export default function Sidebar({ sections, collapsed, onToggle }: { sections: ResolvedNavSection[]; collapsed: boolean; onToggle: () => void }) {
  const { user } = useAuth();
  const [org, setOrg] = useState<OrganizationProfile | null>(null);

  useEffect(() => {
    let cancelled = false;
    shopApi
      .getOrganization()
      .then((d) => !cancelled && setOrg(d))
      .catch(() => !cancelled && setOrg(null));
    return () => {
      cancelled = true;
    };
  }, []);

  const shopName = org?.company_name?.trim() || org?.name?.trim() || 'MyShop';

  return (
    <aside
      aria-label="Main"
      className="flex h-full shrink-0 flex-col border-r border-border bg-side text-side-fg"
      style={{ width: collapsed ? 'var(--sidebar-w-collapsed)' : 'var(--sidebar-w)' }}
    >
      <div className={`flex items-center gap-2.5 ${collapsed ? 'justify-center px-2 pb-3 pt-4' : 'px-4 pb-3 pt-4'}`}>
        <button
          type="button"
          onClick={onToggle}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
          aria-expanded={!collapsed}
          className="grid size-[30px] shrink-0 place-items-center rounded-md bg-gradient-to-br from-primary-500 to-primary-600 text-sm font-bold text-white shadow-mark"
        >
          M
        </button>
        {!collapsed && (
          <div className="min-w-0">
            <p className="truncate text-ui font-bold text-fg" title={shopName}>
              {shopName}
            </p>
            <p className="truncate text-tiny text-fg-subtle">{editionLine(org)}</p>
          </div>
        )}
      </div>

      <nav aria-label="Primary" className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {sections.map((section) => (
          <div key={section.id}>
            {!collapsed && (
              <p className="px-3 pb-1.5 pt-3.5 text-micro font-medium uppercase tracking-[0.1em] text-fg-subtle">{section.label}</p>
            )}
            <ul>
              {section.items.map((item) => (
                <li key={item.id}>
                  <NavLink
                    to={item.path}
                    end={item.path === '/'}
                    title={item.label}
                    aria-label={collapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      `group my-px flex items-center gap-2.5 rounded-md text-ui transition-colors ${collapsed ? 'justify-center p-2.5' : 'px-2.5 py-2'} ${
                        isActive
                          ? 'bg-side-active font-semibold text-brand shadow-[inset_0_0_0_1px_rgba(79,70,229,0.12)] dark:text-brand-soft-fg'
                          : 'font-medium text-side-fg hover:bg-surface-3'
                      }`
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <i
                          aria-hidden
                          className={`grid size-[26px] shrink-0 place-items-center rounded-[7px] text-caption font-bold ${
                            isActive ? 'bg-brand text-brand-fg' : 'bg-surface-3 text-fg-muted'
                          }`}
                        >
                          {item.label[0]}
                        </i>
                        {!collapsed && <span className="min-w-0 flex-1 truncate">{item.label}</span>}
                        {!collapsed && item.shortcut && (
                          <b className={`num text-tiny font-normal ${isActive ? 'text-brand dark:text-brand-soft-fg' : 'text-fg-subtle'}`}>{item.shortcut}</b>
                        )}
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      {!collapsed && (
        <div className="flex flex-col gap-1 border-t border-border px-3.5 py-2.5 text-caption text-fg-subtle">
          <span>
            v{__APP_VERSION__} · {EDITION_SHORT[EDITION]}
          </span>
          {user && (
            <span className="truncate">
              {roleLabel(user.role)} · {user.name}
            </span>
          )}
        </div>
      )}
    </aside>
  );
}
