/**
 * WP-08 Option B: the sellable catalog (from the inventory mirror, same mapping and branch stock as the old screen)
 * and matching for the scan box: an exact barcode or SKU wins; otherwise name / SKU / barcode prefix, in stock first.
 */
import { useEffect, useMemo, useState } from 'react';
import { useInventory } from '../../../../context/InventoryContext';
import { usePOS } from '../../../../context/POSContext';
import type { POSProduct } from '../../../../types/pos';
import { computeBranchStockForPos } from '../posProductCardUtils';
import { loadFavoriteProductIds, loadRecentProductIds } from '../posCatalogStorage';
import { shopApi } from '../../../../services/shopApi';

export function usePosCatalog() {
  const { items, catalogReady } = useInventory();
  const { selectedBranchId } = usePOS();
  const products = useMemo<POSProduct[]>(() => {
    const out: POSProduct[] = [];
    for (const inv of items ?? []) {
      if (inv.salesDeactivated) continue;
      const { branchOnHand, branchSellable, onlyExpiredStock, branchFullyReserved } = computeBranchStockForPos(inv, selectedBranchId);
      out.push({
        id: inv.id, sku: inv.sku, barcode: inv.barcode || '', name: inv.name,
        price: Number(inv.retailPrice) || 0, cost: Number(inv.costPrice) || 0,
        categoryId: inv.category || 'others', subcategoryId: inv.subcategoryId, taxRate: Number(inv.taxRate) || 0, isTaxInclusive: true,
        unit: inv.unit || 'pcs', stockLevel: Math.floor(branchSellable), onHandAtBranch: branchOnHand,
        onlyExpiredStock, branchFullyReserved, imageUrl: inv.imageUrl, reorderPoint: inv.reorderPoint ?? 10, popularityScore: 0,
        salesDeactivated: false,
      });
    }
    return out;
  }, [items, selectedBranchId]);

  const [popularIds, setPopularIds] = useState<string[]>([]);
  useEffect(() => {
    shopApi.getPopularProducts(12).then((r: any) => setPopularIds((Array.isArray(r) ? r : r?.data ?? []).map((p: any) => String(p.id)))).catch(() => undefined);
  }, []);

  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const exact = (q: string) => {
    const t = q.trim().toLowerCase();
    if (!t) return null;
    return products.find((p) => p.barcode && p.barcode.toLowerCase() === t) ?? products.find((p) => p.sku.toLowerCase() === t) ?? null;
  };
  const search = (q: string, limit = 8) => {
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const hits = products.filter((p) => p.name.toLowerCase().includes(t) || p.sku.toLowerCase().startsWith(t) || (p.barcode && p.barcode.startsWith(t)));
    hits.sort((a, b) => Number(b.stockLevel > 0) - Number(a.stockLevel > 0) || Number(b.name.toLowerCase().startsWith(t)) - Number(a.name.toLowerCase().startsWith(t)) || a.name.localeCompare(b.name));
    return hits.slice(0, limit);
  };
  const picks = (kind: 'fast' | 'favorites' | 'low' | string, categoryFilter?: (p: POSProduct) => boolean) => {
    if (kind === 'fast') {
      const ids = [...popularIds, ...loadRecentProductIds()];
      const seen = new Set<string>();
      return ids.map((id) => byId.get(id)).filter((p): p is POSProduct => !!p && !seen.has(p.id) && !!seen.add(p.id)).slice(0, 16);
    }
    if (kind === 'favorites') return loadFavoriteProductIds().map((id) => byId.get(id)).filter((p): p is POSProduct => !!p);
    if (kind === 'low') return products.filter((p) => p.stockLevel > 0 && p.stockLevel <= (p.reorderPoint ?? 10)).slice(0, 24);
    return categoryFilter ? products.filter(categoryFilter).slice(0, 40) : [];
  };
  return { products, byId, exact, search, picks, catalogReady };
}
