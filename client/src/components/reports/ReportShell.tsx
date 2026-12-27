/**
 * Report detail shell (prototype reportDetail): ← All reports, title and description, pin, "Auto-print at day close",
 * then the shared filter bar and the report body. Escape goes back to the catalogue.
 */
import React, { useEffect, useMemo } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Printer, Star } from 'lucide-react';
import Button from '../ui/Button';

export interface ReportShellProps {
  title: string;
  description?: string;
  pinned: boolean;
  onTogglePin: () => void;
  filterBar?: React.ReactNode;
  children: React.ReactNode;
}

export default function ReportShell({ title, description, pinned, onTogglePin, filterBar, children }: ReportShellProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const back = useMemo(() => {
    const n = new URLSearchParams(location.search);
    n.delete('view'); // the executive "Year to date" tab; kept, it would reopen the workspace
    const s = n.toString();
    return `/dashboard/reports${s ? `?${s}` : ''}`;
  }, [location.search]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (document.querySelector('[role="dialog"]')) return;
      navigate(back);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, back]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Link to={back} className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-sm font-medium text-fg-muted hover:bg-surface-2 hover:text-fg">
          <ArrowLeft className="size-4" aria-hidden />
          All reports
        </Link>
        <h2 className="text-lg font-semibold text-fg">{title}</h2>
        {description && <span className="text-sm text-fg-subtle">{description}</span>}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" aria-pressed={pinned} onClick={onTogglePin}>
            <Star className={`size-4 ${pinned ? 'text-warning' : ''}`} fill={pinned ? 'currentColor' : 'none'} aria-hidden />
            {pinned ? 'Pinned' : 'Pin'}
          </Button>
        </div>
      </div>
      {filterBar}
      {children}
    </div>
  );
}
