import { useCallback, useEffect, useMemo, useState } from 'react';
import { getShopCategoriesOfflineFirst } from '../../services/categoriesOfflineCache';
import { buildTree, type CategoryNode, type CategoryRecord } from './categoryTree';

/** Window event fired after any category change so every picker on screen reloads (WP-20). */
export const CATEGORIES_CHANGED = 'categories:changed';

export function notifyCategoriesChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CATEGORIES_CHANGED));
}

// One list shared by every picker on screen: a page with several pickers makes one request.
let cached: CategoryRecord[] | null = null;
let cachedTenant: string | null = null;
let inflight: Promise<CategoryRecord[]> | null = null;

const currentTenant = () => {
  try {
    return localStorage.getItem('tenant_id');
  } catch {
    return null;
  }
};

function fetchShared(force: boolean): Promise<CategoryRecord[]> {
  if (cachedTenant !== currentTenant()) cached = null; // another shop signed in on this PC
  if (!force && cached) return Promise.resolve(cached);
  if (inflight) return inflight;
  inflight = getShopCategoriesOfflineFirst()
    .then((list) => {
      cachedTenant = currentTenant();
      return (cached = Array.isArray(list) ? (list as CategoryRecord[]) : []);
    })
    .catch(() => cached ?? [])
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * Shared category data for pickers, filters and the POS rail: offline-first list (IndexedDB cache),
 * archived categories left out by the API, reloaded whenever a category changes anywhere in the app.
 */
export function useCategoryTree(): { rows: CategoryRecord[]; tree: CategoryNode[]; loading: boolean; reload: () => Promise<void> } {
  const [rows, setRows] = useState<CategoryRecord[]>(() => cached ?? []);
  const [loading, setLoading] = useState(!cached);

  const load = useCallback(async (force: boolean) => {
    const list = await fetchShared(force);
    setRows(list);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load(false);
    const onChange = () => {
      cached = null;
      void load(true);
    };
    window.addEventListener(CATEGORIES_CHANGED, onChange);
    return () => window.removeEventListener(CATEGORIES_CHANGED, onChange);
  }, [load]);

  const tree = useMemo(() => buildTree(rows), [rows]);
  return { rows, tree, loading, reload: () => load(true) };
}
