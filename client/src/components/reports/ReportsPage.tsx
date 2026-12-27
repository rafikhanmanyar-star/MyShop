/**
 * Reports (prototype PAGES.reports, brief §5.10): catalogue with a category rail, search and pins at
 * /dashboard/reports; one report at /dashboard/reports/:category/:slug; built-in workspaces (executive dashboard,
 * audit summary, AI insights, report builder) at /dashboard/reports/view/:panel. Filters live in the URL as before.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Save } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { useReportFilters } from '../../hooks/useReportFilters';
import { roleHasReportPermission } from '../../lib/reportPermissions';
import { shopApi, shopUserApi } from '../../services/shopApi';
import { reportsApi, type ReportCatalogEntry } from '../../services/reportsApi';
import { exportReportTable } from '../../utils/reportExport';
import type { ReportCategoryId, ReportFilterState } from '../../types/reports';
import { isReportCategoryId, sanitizeReportFilters } from '../../types/reports';
import { EDITION, hasFeature } from '../../config/edition';
import PageLayout from '../ui/PageLayout';
import Button from '../ui/Button';
import ReportCatalogue from './catalogue/ReportCatalogue';
import { buildCatalogue } from './catalogue/catalogueModel';
import { usePinnedReports } from './catalogue/usePinnedReports';
import ReportFilterBar from './ReportFilterBar';
import ReportDetailPage from './ReportDetailPage';
import ReportPanelView, { type FilterBarOptions } from './ReportPanelView';

type Named = { id: string; name: string };

const ReportsPage: React.FC = () => {
  const { user } = useAuth();
  const { branches, selectedBranchId } = useBranch();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { category, filters, setFilters, commitFiltersToUrl, setSearchDebounced, range } = useReportFilters();
  const pins = usePinnedReports(user?.id);

  const [entries, setEntries] = useState<ReportCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [savedItems, setSavedItems] = useState<{ id: string; name: string; categorySlug: string }[]>([]);
  const [warehouses, setWarehouses] = useState<Named[]>([]);
  const [brands, setBrands] = useState<Named[]>([]);
  const [users, setUsers] = useState<Named[]>([]);

  const canExport = roleHasReportPermission(user?.role, 'reports.export');
  const perms = useMemo(
    () => ({
      canAudit: roleHasReportPermission(user?.role, 'reports.audit'),
      canAi: roleHasReportPermission(user?.role, 'reports.ai'),
      canCustom: roleHasReportPermission(user?.role, 'reports.custom'),
    }),
    [user?.role]
  );

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await reportsApi.catalog();
      setEntries(res.items || []);
    } catch (e: any) {
      setCatalogError(e?.message || e?.error || 'The report list did not load.');
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [w, br, u] = await Promise.all([shopApi.getWarehouses(), shopApi.getShopBrands(), shopUserApi.getUsers()]);
        if (cancelled) return;
        setWarehouses((w || []).map((x: { id: string; name?: string; code?: string }) => ({ id: x.id, name: x.name || x.code || x.id })));
        setBrands((br || []).filter((x: { is_active?: boolean }) => x.is_active !== false).map((x: { id: string; name: string }) => ({ id: x.id, name: x.name })));
        setUsers((u || []).map((x: { id: string; name?: string; username?: string }) => ({ id: x.id, name: x.name || x.username || x.id })));
      } catch {
        if (!cancelled) {
          setWarehouses([]);
          setBrands([]);
          setUsers([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshSaved = useCallback(async () => {
    try {
      const res = await reportsApi.listSaved();
      setSavedItems((res.items as any[]).map((r) => ({ id: r.id, name: r.name, categorySlug: r.categorySlug })));
    } catch {
      setSavedItems([]);
    }
  }, []);

  useEffect(() => {
    void refreshSaved();
  }, [refreshSaved]);

  const items = useMemo(() => buildCatalogue(entries, EDITION, perms), [entries, perms]);

  const onSaveFilterPreset = async (name: string) => {
    await reportsApi.createFilterPreset({ name, filters });
    alert('Filters saved.');
  };
  const onLoadPresets = async () => {
    const res = await reportsApi.listFilterPresets();
    return (res.items as any[]).map((r) => ({ id: r.id, name: r.name }));
  };
  const onApplyPreset = async (id: string) => {
    const res = await reportsApi.listFilterPresets();
    const row = (res.items as any[]).find((r) => r.id === id);
    if (!row?.filters) return null;
    return { ...filters, ...sanitizeReportFilters(row.filters as Record<string, unknown>) } as ReportFilterState;
  };

  const onSaveView = async () => {
    const name = window.prompt('Save this view as…');
    if (!name?.trim()) return;
    try {
      await reportsApi.createSaved({ name: name.trim(), categorySlug: category, definition: { filters, range } });
      await refreshSaved();
    } catch (e: any) {
      alert(e?.message || 'Failed to save');
    }
  };

  const openCategory = (id: ReportCategoryId) => {
    const n = new URLSearchParams(searchParams);
    n.set('cat', id);
    n.delete('view');
    navigate({ pathname: '/dashboard/reports', search: n.toString() }, { replace: true });
  };

  const renderFilterBar = (exports: React.ReactNode, opts: FilterBarOptions = {}) => (
    <ReportFilterBar
      filters={filters}
      setFilters={setFilters}
      commitFiltersToUrl={commitFiltersToUrl}
      setSearchDebounced={setSearchDebounced}
      branches={branches.map((b) => ({ id: b.id, name: b.name }))}
      users={users}
      warehouses={warehouses}
      brands={brands}
      showStore={hasFeature('multiStore')}
      showCounterFilters={hasFeature('counterFilters')}
      cashierSupported={Boolean(opts.cashierSupported)}
      moreFilters={Boolean(opts.moreFilters)}
      exports={exports}
      onSavePreset={onSaveFilterPreset}
      onLoadPresets={onLoadPresets}
      onApplyPreset={onApplyPreset}
    />
  );

  const savedViews = (
    <>
      {savedItems.length > 0 && (
        <select
          aria-label="Saved views"
          className="input input-text h-9 max-w-[220px] rounded-lg px-2.5 text-sm"
          value=""
          onChange={async (e) => {
            const row = savedItems.find((s) => s.id === e.target.value);
            if (row?.categorySlug && isReportCategoryId(row.categorySlug)) openCategory(row.categorySlug);
            await refreshSaved();
          }}
        >
          <option value="">Saved views…</option>
          {savedItems.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      )}
      <Button type="button" variant="secondary" size="sm" onClick={onSaveView}>
        <Save className="size-4" aria-hidden /> Save view
      </Button>
    </>
  );

  // Older links (dashboard "Year to date") open the executive workspace: ?cat=executive&view=yearly.
  const legacyPanel = searchParams.get('view') && category === 'executive';

  return (
    <PageLayout title="Reports">
      <Routes>
        <Route
          index
          element={
            legacyPanel ? (
              <Navigate replace to={{ pathname: '/dashboard/reports/view/executive', search: location.search }} />
            ) : (
              <ReportCatalogue
                items={items}
                loading={catalogLoading}
                error={catalogError}
                onRetry={() => void loadCatalog()}
                pins={pins}
                category={searchParams.get('cat')}
                onCategory={openCategory}
                extra={savedViews}
              />
            )
          }
        />
        <Route
          path="view/:panelId"
          element={
            <ReportPanelView
              filters={filters}
              range={range}
              pins={pins}
              perms={perms}
              canExport={canExport}
              branchLabel={branches.find(b=>b.id===(filters.branchId||(hasFeature('multiStore')?null:selectedBranchId)))?.name||(filters.branchId?'Selected branch':'All permitted branches')}
              renderFilterBar={renderFilterBar}
            />
          }
        />
        <Route path=":reportCategory/:reportSlug" element={<ReportDetailPage catalog={entries} pins={pins} renderFilterBar={renderFilterBar} />} />
      </Routes>
    </PageLayout>
  );
};

export default ReportsPage;
