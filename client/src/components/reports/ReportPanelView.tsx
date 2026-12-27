/**
 * Built-in report workspaces (`/dashboard/reports/view/:panel`): executive dashboard, audit summary, AI insights and
 * the report builder, inside the same shell and filter bar as the catalogue reports.
 */
import React, { useEffect } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { Printer } from 'lucide-react';
import Button from '../ui/Button';
import EmptyState from '../ui/EmptyState';
import { EDITION } from '../../config/edition';
import { editionHasReport } from '../../shared/editionFeatures';
import type { ReportFilterState } from '../../types/reports';
import ReportShell from './ReportShell';
import type { PinnedReports } from './catalogue/usePinnedReports';
import { type CataloguePermissions, panelItem } from './catalogue/catalogueModel';
import ExecutiveDashboardPanel from './executive-dashboard/ExecutiveDashboardPanel';
import AuditReportsPanel from './audit/AuditReportsPanel';
import AIInsightsPanel from './ai-insights/AIInsightsPanel';
import CustomReportBuilder from './custom-builder/CustomReportBuilder';

export type FilterBarOptions = { cashierSupported?: boolean; moreFilters?: boolean };

export interface ReportPanelViewProps {
  filters: ReportFilterState;
  range: { from: string; to: string };
  pins: PinnedReports;
  perms: CataloguePermissions;
  canExport: boolean;
  branchLabel:string;
  renderFilterBar: (exports: React.ReactNode, opts?: FilterBarOptions) => React.ReactNode;
}

const Blocked: React.FC<{ text: string }> = ({ text }) => (
  <div className="rounded-xl border border-border bg-surface-1">
    <EmptyState title="Not available" description={text} />
  </div>
);

export default function ReportPanelView({ filters, range, pins, perms, canExport, branchLabel, renderFilterBar }: ReportPanelViewProps) {
  const [params] = useSearchParams();
  const { panelId = '' } = useParams<{ panelId: string }>();
  const item = panelItem(panelId);
  const { markOpened } = pins;
  const itemKey = item?.key;

  useEffect(() => {
    if (itemKey) markOpened(itemKey);
  }, [itemKey, markOpened]);

  if (!item || !editionHasReport(EDITION, item.category)) {
    return <Blocked text="These reports are not available in this edition." />;
  }

  const exports = (
    <>
      <Button type="button" variant="secondary" size="sm" onClick={() => window.print()}>
        <Printer className="size-4" aria-hidden />
        Print
      </Button>
    </>
  );

  let body: React.ReactNode;
  let bar: React.ReactNode = renderFilterBar(exports);
  switch (item.panel) {
    case 'executive':
      body = <ExecutiveDashboardPanel filters={filters} range={range} canExport={canExport} branchLabel={branchLabel} />;
      bar = params.get('view') === 'yearly' ? exports : renderFilterBar(exports, { cashierSupported: true, moreFilters: true });
      break;
    case 'audit':
      body = perms.canAudit ? <AuditReportsPanel /> : <Blocked text="Audit reports need administrator access." />;
      break;
    case 'ai':
      body = perms.canAi ? <AIInsightsPanel /> : <Blocked text="AI insights are not enabled for this role." />;
      bar = null;
      break;
    case 'custom':
      body = perms.canCustom ? <CustomReportBuilder /> : <Blocked text="The report builder needs more permissions." />;
      bar = null;
      break;
  }

  return (
    <ReportShell
      title={item.title}
      description={item.description}
      pinned={pins.isPinned(item.key)}
      onTogglePin={() => pins.togglePin(item.key)}
      filterBar={bar}
    >
      {body}
    </ReportShell>
  );
}
