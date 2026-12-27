import Publication from '../Publication';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from '../../../ui/Button';
import { useToast } from '../../../ui/Toast';
import { useAuth } from '../../../../context/AuthContext';
import { useInventory } from '../../../../context/InventoryContext';
import { shopApi, type CategoryStats } from '../../../../services/shopApi';
import CategoryDialog, { type CategoryDialogKind } from '../../../categories/CategoryDialog';
import { CATEGORIES_CHANGED, notifyCategoriesChanged } from '../../../categories/useCategoryTree';
import { UNCATEGORISED, buildTree, findNode, searchTree, type CategoryRecord } from '../../../categories/categoryTree';
import CategoryTreeList from './CategoryTreeList';
import CategoryDetail, { type CategoryAction } from './CategoryDetail';
import CategoryActionDialogs, { type ActionDialog } from './CategoryActionDialogs';
import { exportExcel, exportJson, parseImportFile, runImport } from './categoryImportExport';

/**
 * WP-20 — Items & Stock › Categories (brief §5.4, prototype v11 captures c01, c02, c13): split view with the
 * category tree (search, + Main, counts, Import / Export / Show archived) and the detail pane (KPIs, items,
 * actions). Every write is owner-only (API + UI, owner decision 2).
 */
export default function CategoriesTab() {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const { user } = useAuth();
  const canManage = user?.role === 'admin';
  const { items, refreshItems } = useInventory();
  const [rows, setRows] = useState<CategoryRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [totalItems, setTotalItems] = useState(0);
  const [uncCount, setUncCount] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const [q, setQ] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [stats, setStats] = useState<CategoryStats | null>(null);
  const [edit, setEdit] = useState<{ kind: CategoryDialogKind; id?: string } | null>(null);
  const [action, setAction] = useState<ActionDialog>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const o = await shopApi.getCategoryOverview(showArchived);
      setRows(o.categories as CategoryRecord[]);
      setTotalItems(o.totalItems);
      setUncCount(o.uncategorisedCount);
      setLoaded(true);
    } catch (e: any) {
      toastRef.current.error(e?.error || e?.message || 'Could not load categories');
    }
  }, [showArchived]);

  useEffect(() => {
    void load();
    const onChange = () => void load();
    window.addEventListener(CATEGORIES_CHANGED, onChange);
    return () => window.removeEventListener(CATEGORIES_CHANGED, onChange);
  }, [load]);

  const fullTree = useMemo(() => buildTree(rows, { includeArchived: showArchived }), [rows, showArchived]);
  const activeTree = useMemo(() => buildTree(rows), [rows]);
  const visibleTree = useMemo(() => searchTree(fullTree, q), [fullTree, q]);

  useEffect(() => {
    if (!loaded) return;
    if (selectedId && (selectedId === UNCATEGORISED || findNode(fullTree, selectedId))) return;
    setSelectedId(fullTree[0]?.id ?? UNCATEGORISED);
  }, [fullTree, selectedId, loaded]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    setStats(null);
    shopApi
      .getCategoryStats(selectedId)
      .then((s) => !cancelled && setStats(s))
      .catch(() => !cancelled && setStats(null));
    return () => {
      cancelled = true;
    };
  }, [selectedId, rows]);

  // "/" focuses the category search (prototype keyboard map).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const subCount = rows.filter((r) => r.parent_id && !r.archived_at).length;
  const mainCount = activeTree.length + 1; // + Uncategorised (system), as in the prototype summary
  const selectedCount =
    selectedId === UNCATEGORISED ? uncCount : (findNode(fullTree, selectedId)?.node.item_count ?? 0);

  const afterChange = async () => {
    setAction(null);
    await refreshItems({ force: true }).catch(() => {});
  };

  const onAction = async (a: CategoryAction, productId?: string) => {
    if (a === 'sub') setEdit({ kind: 'sub', id: selectedId });
    else if (a === 'edit') setEdit({ kind: 'edit', id: selectedId });
    else if (a === 'restore') {
      try {
        await shopApi.restoreCategory(selectedId);
        toast.success('Category restored');
        notifyCategoriesChanged();
      } catch (e: any) {
        toast.error(e?.error || e?.message || 'Could not restore');
      }
    } else setAction({ kind: a, id: selectedId, productId });
  };

  const download = (blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const el = document.createElement('a');
    el.href = url;
    el.download = name;
    el.click();
    URL.revokeObjectURL(url);
  };

  const onExport = () => {
    const day = new Date().toISOString().slice(0, 10);
    const active = rows.filter((r) => !r.archived_at);
    exportExcel(active, `categories-${day}.xlsx`);
    download(exportJson(active), `categories-${day}.json`);
    toast.success('Exported (Excel + JSON)');
  };

  const onImport = async (file?: File) => {
    if (!file) return;
    try {
      const plan = await parseImportFile(file);
      if (!plan.length) {
        toast.error('No categories found in the file.');
        return;
      }
      const r = await runImport(rows.filter((x) => !x.archived_at), plan);
      toast.success(`${r.created} created · ${r.existed} already existed`);
      notifyCategoriesChanged();
    } catch (e: any) {
      toast.error(e?.error || e?.message || 'Import failed');
    }
  };

  return (
    <div className="flex min-h-[520px] min-w-0 flex-1 overflow-hidden rounded-sm border border-border max-[900px]:flex-col">
      <aside className="flex min-h-0 w-[360px] shrink-0 flex-col border-r border-border bg-surface-1 max-[900px]:max-h-[360px] max-[900px]:w-full max-[900px]:border-r-0 max-[900px]:border-b">
        <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5">
          <Publication />
          <div className="flex items-center gap-2">
            <input
              ref={searchRef}
              className="input min-w-0 flex-1"
              placeholder="Search categories…"
              aria-label="Search categories"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {canManage && (
              <Button size="sm" onClick={() => setEdit({ kind: 'main' })}>
                + Main
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs">
            <span className="text-fg-muted">
              {mainCount} main · {subCount} sub · {totalItems} items
            </span>
            <span className="ml-auto flex items-center">
              {canManage && (
                <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}>
                  Import
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={onExport}>
                Export
              </Button>
              <Button size="sm" variant="ghost" aria-pressed={showArchived} onClick={() => setShowArchived((v) => !v)}>
                {showArchived ? 'Hide archived' : 'Show archived'}
              </Button>
            </span>
            <input
              ref={fileRef}
              type="file"
              accept=".json,.xlsx,.xls,application/json"
              className="hidden"
              tabIndex={-1}
              aria-hidden
              onChange={(e) => {
                void onImport(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
        </div>
        <CategoryTreeList tree={visibleTree} uncategorisedCount={uncCount} selectedId={selectedId} onSelect={setSelectedId} />
      </aside>

      <CategoryDetail
        tree={fullTree}
        selectedId={selectedId}
        itemCount={selectedCount}
        stats={stats}
        items={items}
        canManage={canManage}
        onAction={onAction}
      />

      {edit && (
        <CategoryDialog
          open
          kind={edit.kind}
          tree={activeTree}
          targetId={edit.id}
          onClose={() => setEdit(null)}
          onSaved={(id) => {
            if (edit.kind !== 'edit') setSelectedId(id);
          }}
        />
      )}
      <CategoryActionDialogs
        dialog={action}
        tree={activeTree}
        items={items}
        itemCount={selectedCount}
        onClose={() => setAction(null)}
        onDone={afterChange}
      />
    </div>
  );
}
