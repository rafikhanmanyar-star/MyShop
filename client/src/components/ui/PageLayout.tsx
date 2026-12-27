import React from 'react';
import { useSetPageTitle } from '../shell/pageTitle';

/**
 * PageLayout — standard page scaffold under the top bar: optional subtitle + actions row, a
 * filters bar and the content. `title` replaces the nav-derived top-bar title when given.
 *
 *   <PageLayout subtitle="All posted expenses" actions={<Button>Add expense</Button>} filters={<Chips … />}>
 *     <DataTable … />
 *   </PageLayout>
 */
export interface PageLayoutProps {
  title?: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  filters?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export default function PageLayout({ title, subtitle, actions, filters, children, className = '' }: PageLayoutProps) {
  useSetPageTitle(title);
  return (
    <div className={`flex min-h-0 min-w-0 flex-1 flex-col gap-4 ${className}`}>
      {(subtitle || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {subtitle ? <p className="text-sm text-fg-muted">{subtitle}</p> : <span />}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {filters && <div className="flex flex-wrap items-center gap-2">{filters}</div>}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
