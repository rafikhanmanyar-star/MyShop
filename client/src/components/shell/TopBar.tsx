import React from 'react';
import { useLocation } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useInventoryPageHeaderPayload } from '../../context/InventoryPageHeaderContext';
import { useProcurementPageHeaderPayload } from '../../context/ProcurementPageHeaderContext';
import { editionLabel } from '../../config/edition';
import { AppHeaderToolbar } from '../AppHeader';
import Button from '../ui/Button';
import SegmentedTabs from '../ui/SegmentedTabs';
import { useShell } from './ShellContext';
import { usePageTitleOverride } from './pageTitle';
import CorrectionsChip from '../corrections/CorrectionsChip';

/**
 * Top bar — prototype v11 `.theme-modern .topbar`: 56 px, transparent, title (18/700) with the
 * edition crumb beside it, the "Search or jump to… Ctrl K" pill (opens the palette), notifications
 * (Cloud only) and the account avatar. Hidden on POS.
 */
export default function TopBar({ title }: { title: string | null }) {
  const { setPaletteOpen } = useShell();
  const override = usePageTitleOverride();
  const crumb = editionLabel() ?? 'MyShop Cloud';

  return (
    <header className="flex h-14 shrink-0 items-center gap-3 pl-[18px] pr-5">
      <h1 className="truncate text-xl font-bold tracking-[-0.01em] text-fg">{override ?? title ?? 'MyShop'}</h1>
      <span className="shrink-0 text-meta text-fg-subtle">{crumb}</span>
      <span className="ml-auto" />
      <CorrectionsChip />
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        aria-keyshortcuts="Control+K"
        className="flex w-[280px] min-w-0 items-center justify-between gap-2 rounded-full border border-border bg-surface-1 px-3.5 py-[7px] text-meta text-fg-subtle shadow-card hover:border-border-strong"
      >
        <span className="truncate">Search or jump to…</span>
        <kbd>Ctrl K</kbd>
      </button>
      <AppHeaderToolbar />
    </header>
  );
}

/**
 * Section tabs that Inventory / Procurement register through their page-header contexts; rendered
 * as the first row of the content area (segmented tabs, as `.pill-tabs` in the prototype).
 */
export function SectionTabs() {
  const { pathname } = useLocation();
  const inventory = useInventoryPageHeaderPayload();
  const procurement = useProcurementPageHeaderPayload();
  const tabs = pathname === '/inventory' ? inventory : pathname === '/procurement' ? procurement : null;
  if (!tabs) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 overflow-x-auto">
        <SegmentedTabs
          label={pathname === '/inventory' ? 'Inventory sections' : 'Purchases sections'}
          items={tabs.tabs.map((t) => ({
            id: t.id,
            label: (
              <span className="flex items-center gap-1.5 whitespace-nowrap [&_svg]:size-4">
                {t.icon}
                {t.label}
              </span>
            ),
          }))}
          value={tabs.activeTab}
          onChange={(id) => tabs.setActiveTab(id as never)}
        />
      </div>
      {pathname === '/inventory' && inventory && (
        <Button onClick={inventory.onNewSku}>
          <Plus aria-hidden className="size-4" />
          New SKU
        </Button>
      )}
    </div>
  );
}
