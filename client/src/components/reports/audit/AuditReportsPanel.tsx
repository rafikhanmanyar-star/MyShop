import {Link} from 'react-router-dom';
import React, { useEffect, useState } from 'react';
import Card from '../../ui/Card';
import KpiTile from '../../ui/KpiTile';
import { reportsApi, type AuditSummaryResponse } from '../../../services/reportsApi';
import { useReportFilters } from '../../../hooks/useReportFilters';

/** Audit summary workspace: void, discount and price-override counts, system log totals and risk signals. */
const AuditReportsPanel: React.FC = () => {
  const { filters, range } = useReportFilters();
  const [data, setData] = useState<AuditSummaryResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [attempt,retry]=useState(0);
  const from = range.from;
  const to = range.to;
  const branch = filters.branchId?.trim() || null;

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      setErr('Select a valid date range in the filters above.');
      setData(null);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);setData(null);
      setErr(null);
      try {
        const res = await reportsApi.auditSummary({ from, to, branchId: branch });
        if(!res?.checksComplete || !Array.isArray(res.suspicious) || res.range?.from!==from || res.range?.to!==to)
          throw Error('Incomplete audit checks.');
        if (!cancelled) setData(res);
      } catch (e: any) {
        if (!cancelled) setErr(e?.message || e?.error || 'Unable to load audit summary');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [from, to, branch,attempt]);


  if (err) {
    return <div role="alert" className="rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-sm text-fg">
      Audit checks unavailable. <button className="underline" onClick={()=>retry(n=>n+1)}>Retry</button>
    </div>;
  }

  return (
    <div className="space-y-4">
      {loading && !data && <p className="text-sm text-fg-muted">Loading audit summary…</p>}

      {data && (
        <>
          <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
            <KpiTile label="Voided receipts" value={<span className="num">{data.voidTransactions.count}</span>} hint={`Trend: ${data.voidTransactions.trend}`} />
            <KpiTile label="Voided or refunded" value={<span className="num">{data.cancelledInvoices.count}</span>} hint="Cancelled or refunded sales in range" />
            <KpiTile label="Receipts with a discount" value={<span className="num">{data.discountAudit.linesWithDiscount}</span>} />
            <KpiTile label="Price override lines" value={<span className="num">{data.priceOverrides.lineCount}</span>} />
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <Card title="System logs · whole shop">
              <p className="text-sm text-fg-muted">
                <span className="num font-semibold text-fg">{data.systemLogs.entries}</span> entries,{' '}
                <span className="num font-semibold text-danger">{data.systemLogs.failedEntries}</span> with errors.
              </p>
              {data.systemLogs.topModules.length > 0 && (
                <ul className="mt-3 space-y-1 text-sm text-fg">
                  {data.systemLogs.topModules.map((m) => (
                    <li key={m.module} className="flex justify-between gap-2">
                      <span className="truncate font-mono text-xs">{m.module || '(empty)'}</span>
                      <span className="num shrink-0 font-semibold">{m.count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Risk signals">
              <p>Voids above 8% of all tickets per operator, or above 5% per operator and channel. A ticket may affect both checks.</p>
              <Link className="text-brand underline" to={'/dashboard/reports/audit/suspicious-activity-detection?'+
                new URLSearchParams({preset:'custom',from,to,...(branch?{branch}:{})})}>View channel flags</Link>
              {data.suspicious.length === 0 ? (
                <p className="text-sm text-fg-muted">Neither void-rate threshold was exceeded in this period.</p>
              ) : (
                <ul className="space-y-2">
                  {data.suspicious.map((s, i) => (
                    <li key={i} className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-sm">
                      <p className="font-semibold text-fg">{s.label}</p>
                      <p className="mt-0.5 text-xs text-fg-muted">{s.detail}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
          <p className="text-caption text-fg-subtle">Each audit report is listed under Audit &amp; Security in the report list.</p>
        </>
      )}
    </div>
  );
};

export default AuditReportsPanel;
