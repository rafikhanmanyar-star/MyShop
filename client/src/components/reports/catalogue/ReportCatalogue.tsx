/**
 * Reports catalogue (prototype PAGES.reports): category rail with counts, search across every report (`/` focuses it),
 * pinned reports on top, cards with a description and a pin star. Cards open the report detail or a workspace.
 */
import {RegisterOptions} from '../RegisterControls'
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Search, Star } from 'lucide-react';
import Badge from '../../ui/Badge';
import Button from '../../ui/Button';
import EmptyState from '../../ui/EmptyState';
import type { ReportCategoryId } from '../../../types/reports';
import type { PinnedReports } from './usePinnedReports';
import { type CatalogueItem, categoryLabel, pinnedFirst, railCounts, searchCatalogue } from './catalogueModel';

export interface ReportCatalogueProps {
  items: CatalogueItem[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  pins: PinnedReports;
  /** Category from the URL (`?cat=`); falls back to the first rail row. */
  category: string | null;
  onCategory: (id: ReportCategoryId) => void;
  /** Right side of the search row (saved views). */
  extra?: React.ReactNode;
}

function ReportCard({ item, pins, showCategory, search }: { item: CatalogueItem; pins: PinnedReports; showCategory: boolean; search: string }) {
  const pinned = pins.isPinned(item.key);
  return (
    <div className="relative rounded-xl border border-border bg-surface-1 transition-colors hover:border-brand/50 hover:bg-surface-2" data-testid="report-card">
      <Link
        to={`/dashboard/reports/${item.path}${search}`}
        onClick={() => pins.markOpened(item.key)}
        className="flex h-full flex-col gap-1 rounded-xl px-3.5 py-3 pr-10 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="text-sm font-semibold text-fg">{item.title}</span>
        {item.description && <span className="text-xs text-fg-muted">{item.description}</span>}
        {showCategory && (
          <Badge tone="muted" className="mt-1 self-start">
            {categoryLabel(item.category)}
          </Badge>
        )}
      </Link>
      <button
        type="button"
        onClick={() => pins.togglePin(item.key)}
        aria-pressed={pinned}
        aria-label={pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
        title={pinned ? 'Unpin' : 'Pin to top'}
        className={`absolute right-2 top-2 rounded-md p-1.5 transition-colors hover:bg-surface-3 ${pinned ? 'text-warning' : 'text-fg-subtle'}`}
      >
        <Star className="size-4" fill={pinned ? 'currentColor' : 'none'} />
      </button>
    </div>
  );
}

const Grid: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">{children}</div>
);
const SectionLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="mb-2 text-caption font-semibold uppercase tracking-wide text-fg-subtle">{children}</p>
);

export default function ReportCatalogue({ items, loading, error, onRetry, pins, category, onCategory, extra }: ReportCatalogueProps) {
  const location = useLocation();
  const [alpha,setAlpha]=useState(false)
  const [pinsOnly,setPinsOnly]=useState(false)
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const rail = useMemo(() => railCounts(items), [items]);
  const active = rail.find((c) => c.id === category)?.id ?? rail[0]?.id;
  const q = query.trim();
  const pinnedItems = useMemo(() => pinnedFirst(items, pins.pins).filter((i) => pins.pins.includes(i.key)), [items, pins.pins]);
  const matches = useMemo(
    () => (q ? searchCatalogue(items, q) : pinnedFirst(items.filter((i) => i.category === active), pins.pins)),
    [items, q, active, pins.pins]
  );
  const list=matches.filter(item=>!pinsOnly||pins.pins.includes(item.key))
  if(alpha)list.sort((a,b)=>a.title.localeCompare(b.title)||a.key.localeCompare(b.key))
  const recent = pins.recent.map((k) => items.find((i) => i.key === k)).filter((i): i is CatalogueItem => Boolean(i));
  const search = location.search || '';

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="relative w-full max-w-sm">
          <span className="sr-only">Search reports</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
            placeholder={`Search ${items.length} reports…`}
            className="input input-text block w-full rounded-lg py-2 pl-9 pr-10 text-sm"
          />
          <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-border px-1.5 text-caption text-fg-subtle">/</kbd>
        </label>
        <span className="text-caption text-fg-subtle">
          Pinned {pins.pins.length}
          {recent.length > 0 && <> · Recent: {recent.map((r) => r.title).join(', ')}</>}
        </span>
        <RegisterOptions>
          <label><input type="checkbox" checked={alpha} onChange={e=>setAlpha(e.target.checked)}/> Sort by name</label>
          <label><input type="checkbox" checked={pinsOnly} onChange={e=>setPinsOnly(e.target.checked)}/> Pinned only</label>
          <button type="button" onClick={()=>{setPinsOnly(false);setAlpha(false);setQuery('');searchRef.current?.focus()}}>Reset filters</button>
        </RegisterOptions>
        {extra && <div className="ml-auto flex items-center gap-2">{extra}</div>}
      </div>

      {error ? (
        <div className="rounded-xl border border-border bg-surface-1">
          <EmptyState title="Could not load the report list" description={error} action={<Button variant="secondary" onClick={onRetry}>Try again</Button>} />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 overflow-hidden rounded-xl border border-border bg-surface-1 lg:grid-cols-[220px_1fr]">
          <nav aria-label="Report categories" className="flex gap-1 overflow-x-auto border-b border-border p-2 lg:flex-col lg:overflow-y-auto lg:border-b-0 lg:border-r">
            {rail.map((c) => {
              const on = !q && c.id === active;
              return (
                <button
                  key={c.id}
                  type="button"
                  aria-current={on ? 'true' : undefined}
                  onClick={() => {
                    setQuery('');
                    onCategory(c.id);
                  }}
                  className={`flex shrink-0 items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left text-sm transition-colors ${
                    on ? 'bg-brand-soft font-semibold text-brand' : 'text-fg hover:bg-surface-2'
                  }`}
                >
                  <span className="whitespace-nowrap">{c.label}</span>
                  <span className="num text-caption text-fg-subtle" data-testid={`rail-count-${c.id}`}>
                    {c.count}
                  </span>
                </button>
              );
            })}
          </nav>
          <div className="min-h-0 overflow-y-auto p-4">
            {loading && items.length === 0 ? (
              <p className="text-sm text-fg-muted">Loading reports…</p>
            ) : (
              <>
                {!q && pinnedItems.length > 0 && (
                  <section className="mb-5" aria-label="Pinned reports">
                    <SectionLabel>Pinned</SectionLabel>
                    <Grid>
                      {pinnedItems.map((i) => (
                        <ReportCard key={i.key} item={i} pins={pins} showCategory search={search} />
                      ))}
                    </Grid>
                  </section>
                )}
                <section aria-label={q ? 'Search results' : categoryLabel(active ?? '')}>
                  <SectionLabel>{q ? `${list.length} found` : categoryLabel(active ?? '')}</SectionLabel>
                  {list.length === 0 ? (
                    <EmptyState title="No report matches" description="Try another word, or clear the search." />
                  ) : (
                    <Grid>
                      {list.map((i) => (
                        <ReportCard key={i.key} item={i} pins={pins} showCategory={Boolean(q)} search={search} />
                      ))}
                    </Grid>
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
