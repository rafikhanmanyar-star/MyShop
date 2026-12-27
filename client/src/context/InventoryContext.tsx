
import React, { createContext, useContext, useState, useCallback, useMemo, useRef, startTransition } from 'react';
import { IS_STANDALONE } from '../config/edition';
import { canReachServer } from '../config/connectivity';
import { useLocation } from 'react-router-dom';
import {
    InventoryItem,
    Warehouse,
    StockMovement,
    StockAdjustment,
    StockTransfer
} from '../types/inventory';
import { shopApi } from '../services/shopApi';
import { useAuth } from './AuthContext';
import { getFullImageUrl, getBaseUrl } from '../config/apiUrl';
import { fetchAndCacheImage } from '../services/imageCache';
import { isOnline, processPendingProductQueue } from '../services/productSyncService';
import {
    addPendingProduct,
    getAllPendingProducts,
    saveLocalImageBlob,
    type PendingProductPayload,
} from '../services/productSyncStore';
import { subscribeToOnline } from '../services/productSyncService';
import { showAppToast } from '../utils/appToast';
import type { ProductApiResult } from '../services/shopApi';
import { notRecorded, syncMirrorAllowed, writeQueueAllowed } from '../offline/browserQueue';
import { getAllLocalSkus, getMirrorWarehouses, getSyncMeta, isOfflineMirrorForTenant } from '../offline/localDb';
import { routeNeedsCatalog } from '../utils/routeNeedsCatalog';
import { mapRowsInChunks, parseJsonRecord } from '../utils/catalogMapping';
import { resolvePosWarehouseWithStock } from '../components/shop/pos/posProductCardUtils';
import { perfMark, perfMeasure, perfWarn, debugTrace } from '../utils/perfTrace';
import { consumeLastCatalogSyncResult } from '../offline/syncEngine';
import { createCoalescedRunner, GENERIC_CHANGE_EVENT, onShopData, STOCK_EVENTS } from '../services/shopDataEvents';

interface InventoryContextType {
    items: InventoryItem[];
    warehouses: Warehouse[];
    movements: StockMovement[];
    adjustments: StockAdjustment[];
    transfers: StockTransfer[];

    addItem: (item: InventoryItem, imageFile?: File) => Promise<InventoryItem>;
    updateItem: (id: string, updates: Partial<InventoryItem>) => Promise<void>;
    deleteItem: (id: string) => Promise<void>;
    updateStock: (itemId: string, warehouseId: string, delta: number, type: any, referenceId: string, notes?: string,expectedOnHand?:number,firstLot?:string) => void;
    requestTransfer: (transfer: Omit<StockTransfer, 'id' | 'timestamp' | 'status'>, key?: string) => Promise<void>;
    approveAdjustment: (adjustmentId: string) => void;
    refreshWarehouses: () => Promise<void>; // Refresh warehouses list
    refreshItems: (options?: { force?: boolean }) => Promise<void>;
    /** After a sale, patch stock locally instead of re-fetching 10k SKUs. */
    applySaleStockDeductions: (
        sold: { productId: string; quantity: number }[],
        branchId?: string | null
    ) => void;
    /** True once the first catalog slice is in memory (mirror or API). */
    catalogReady: boolean;
    /** Loads movement ledger (lazy; avoids blocking inventory list). */
    loadMovements: () => Promise<void>;

    // Filters & Dashboard Data
    lowStockItems: InventoryItem[];
    totalInventoryValue: number;
    /** Why the catalogue could not be loaded (null when it loaded): a rejected or failed request is not an empty shop. */
    loadError: string | null;
}

const InventoryContext = createContext<InventoryContextType | undefined>(undefined);

/** True if the error indicates server/network unavailability so we should save locally and sync later. */
function isRetryableServerOrNetworkError(error: any): boolean {
    const status = error?.status;
    if (status === 0 || status === 502 || status === 503 || status === 504) return true;
    const msg = String(error?.error ?? error?.message ?? '').toLowerCase();
    return /unavailable|bad gateway|network|timed out|overloaded|failed to fetch|networkerror|no internet/i.test(msg);
}

function parseProductAttributesClient(val: unknown): Record<string, string | number | boolean> | undefined {
    if (val == null) return undefined;
    if (typeof val === 'object' && !Array.isArray(val)) {
        const o = val as Record<string, unknown>;
        const out: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(o)) {
            if (v === null || v === undefined) continue;
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                out[k] = v;
            }
        }
        return Object.keys(out).length ? out : undefined;
    }
    if (typeof val === 'string') {
        try {
            const j = JSON.parse(val);
            return parseProductAttributesClient(j);
        } catch {
            return undefined;
        }
    }
    return undefined;
}

async function withRetries<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
    let lastErr: any;
    for (let i = 0; i <= retries; i++) {
        try {
            return await fn();
        } catch (e: any) {
            lastErr = e;
            if (!isRetryableServerOrNetworkError(e) || i === retries) throw e;
            await new Promise((r) => setTimeout(r, 400 * (i + 1)));
        }
    }
    throw lastErr;
}

function mapServerProductToItem(p: any): InventoryItem {
    const w = p.weight;
    const weight =
        w === null || w === undefined || w === ''
            ? undefined
            : (() => {
                  const n = typeof w === 'number' ? w : parseFloat(String(w));
                  return Number.isFinite(n) ? n : undefined;
              })();
    return {
        id: p.id,
        sku: p.sku,
        barcode: p.barcode || undefined,
        name: p.name,
        brand: p.brand || undefined,
        brandId: p.brand_id ? String(p.brand_id) : undefined,
        category: p.category_id || 'General',
        subcategoryId: p.subcategory_id || undefined,
        unit: p.unit || 'pcs',
        weight: weight ?? undefined,
        weightUnit: p.weight_unit ?? undefined,
        size: p.size ?? undefined,
        color: p.color ?? undefined,
        material: p.material ?? undefined,
        originCountry: p.origin_country ?? undefined,
        attributes: parseProductAttributesClient(p.attributes),
        onHand: 0,
        available: 0,
        reserved: 0,
        inTransit: 0,
        damaged: 0,
        costPrice: parseFloat(p.cost_price || '0'),
        retailPrice: parseFloat(p.retail_price || '0'),
        taxRate: parseFloat(p.tax_rate || '0') || 0,
        reorderPoint: p.reorder_point || 10,
        imageUrl: getFullImageUrl(p.image_url) || undefined,
        description: p.mobile_description || p.description || undefined,
        warehouseStock: {},
        warehouseReserved: {},
        salesDeactivated: Boolean(p.sales_deactivated),
    };
}

/** Row from GET /shop/inventory/skus — single round-trip stock + product fields. */
function mapSkuRowToInventoryItem(r: any): InventoryItem {
    const ws = parseJsonRecord(r.warehouse_stock);
    const wsRes = parseJsonRecord(r.warehouse_reserved);
    const wsSell = parseJsonRecord(r.warehouse_sellable);
    const onHand = Number(r.on_hand) || 0;
    const available = Number(r.available) || 0;
    const reserved = Number(r.reserved_total) || 0;
    const exp = r.nearest_expiry;
    const nearestExpiry =
        exp == null || exp === ''
            ? null
            : typeof exp === 'string'
              ? exp.slice(0, 10)
              : String(exp).slice(0, 10);
    const w = r.weight;
    const weight =
        w === null || w === undefined || w === ''
            ? undefined
            : (() => {
                  const n = typeof w === 'number' ? w : parseFloat(String(w));
                  return Number.isFinite(n) ? n : undefined;
              })();
    const costParsed = parseFloat(r.cost_price || '0');
    const retailParsed = parseFloat(r.retail_price || '0');
    return {
        id: r.id,
        sku: r.sku,
        barcode: r.barcode || undefined,
        name: r.name,
        brand: r.brand || undefined,
        brandId: r.brand_id ? String(r.brand_id) : undefined,
        category: r.category_id || 'General',
        subcategoryId: r.subcategory_id || undefined,
        unit: r.unit || 'pcs',
        weight: weight ?? undefined,
        weightUnit: r.weight_unit ?? undefined,
        size: r.size ?? undefined,
        color: r.color ?? undefined,
        material: r.material ?? undefined,
        originCountry: r.origin_country ?? undefined,
        attributes: parseProductAttributesClient(r.attributes),
        onHand,
        available,
        reserved,
        sellableOnHand: available,
        inTransit: 0,
        damaged: 0,
        costPrice: Number.isFinite(costParsed) ? costParsed : 0,
        retailPrice: Number.isFinite(retailParsed) ? retailParsed : 0,
        reorderPoint: r.reorder_point ?? 10,
        imageUrl: getFullImageUrl(r.image_url) || undefined,
        description: r.mobile_description || undefined,
        warehouseStock: ws,
        warehouseReserved: Object.keys(wsRes).length ? wsRes : undefined,
        warehouseSellable: Object.keys(wsSell).length ? wsSell : undefined,
        nearestExpiry: nearestExpiry ?? undefined,
        warehouseExpiry: r.warehouse_expiry ?? undefined,
        salesDeactivated: Boolean(r.sales_deactivated),
    };
}

/** Legacy merge when GET /inventory/skus is empty or unavailable (same rules as original inventory load). */
function mergeLegacyProductsInventory(products: any[], inventory: any[]): InventoryItem[] {
    const stockMap: Record<
        string,
        {
            total: number;
            reserved: number;
            sellable: number;
            byWh: Record<string, number>;
            byWhSellable: Record<string, number>;
            byWhReserved: Record<string, number>;
        }
    > = {};
    inventory.forEach((inv: any) => {
        if (!stockMap[inv.product_id]) {
            stockMap[inv.product_id] = {
                total: 0,
                reserved: 0,
                sellable: 0,
                byWh: {},
                byWhSellable: {},
                byWhReserved: {},
            };
        }
        const qty = parseFloat(inv.quantity_on_hand || '0');
        const reserved = parseFloat(inv.quantity_reserved || '0');
        const availRow =
            parseFloat(inv.sellable_on_hand ?? '0') || Math.max(0, qty - reserved);
        stockMap[inv.product_id].total += qty;
        stockMap[inv.product_id].reserved += reserved;
        stockMap[inv.product_id].sellable += Math.max(0, availRow);
        stockMap[inv.product_id].byWh[inv.warehouse_id] = qty;
        stockMap[inv.product_id].byWhSellable[inv.warehouse_id] = Math.max(0, availRow);
        stockMap[inv.product_id].byWhReserved[inv.warehouse_id] = reserved;
    });
    return products.map((p: any) => {
        const w = p.weight;
        const weight =
            w === null || w === undefined || w === ''
                ? undefined
                : (() => {
                      const n = typeof w === 'number' ? w : parseFloat(String(w));
                      return Number.isFinite(n) ? n : undefined;
                  })();
        return {
        id: p.id,
        sku: p.sku,
        barcode: p.barcode || undefined,
        name: p.name,
        brand: p.brand || undefined,
        brandId: p.brand_id ? String(p.brand_id) : undefined,
        category: p.category_id || 'General',
        subcategoryId: p.subcategory_id || undefined,
        unit: p.unit || 'pcs',
        weight: weight ?? undefined,
        weightUnit: p.weight_unit ?? undefined,
        size: p.size ?? undefined,
        color: p.color ?? undefined,
        material: p.material ?? undefined,
        originCountry: p.origin_country ?? undefined,
        attributes: parseProductAttributesClient(p.attributes),
        onHand: stockMap[p.id]?.total || 0,
        available:
            stockMap[p.id]?.sellable ??
            Math.max(0, (stockMap[p.id]?.total || 0) - (stockMap[p.id]?.reserved || 0)),
        sellableOnHand: stockMap[p.id]?.sellable,
        reserved: stockMap[p.id]?.reserved || 0,
        inTransit: 0,
        damaged: 0,
        costPrice: parseFloat(p.cost_price || '0'),
        retailPrice: parseFloat(p.retail_price || '0'),
        taxRate: parseFloat(p.tax_rate || '0') || 0,
        reorderPoint: p.reorder_point || 10,
        imageUrl: getFullImageUrl(p.image_url) || undefined,
        description: p.mobile_description || p.description || undefined,
        warehouseStock: stockMap[p.id]?.byWh || {},
        warehouseReserved:
            stockMap[p.id]?.byWhReserved && Object.keys(stockMap[p.id].byWhReserved).length
                ? stockMap[p.id].byWhReserved
                : undefined,
        warehouseSellable: stockMap[p.id]?.byWhSellable || undefined,
        salesDeactivated: Boolean(p.sales_deactivated),
    };
    });
}

function mapMovementRows(movementList: any[]): StockMovement[] {
    return movementList.map((m: any) => ({
        id: m.id,
        itemId: m.product_id,
        itemName: m.product_name || 'Unknown Item',
        sku: m.sku || undefined,
        type: m.type as any,
        quantity: parseFloat(m.quantity),
        warehouseOnHand: m.warehouse_on_hand == null ? m.warehouse_on_hand : Number(m.warehouse_on_hand),
        beforeQty: 0,
        afterQty: 0,
        warehouseId: m.warehouse_id,
        businessRef:m.business_ref,
        referenceId: m.reference_id || 'N/A',
        timestamp: m.created_at,
        userId: m.user_id || 'system',
        notes: m.reason,
    }));
}

async function mergePendingIntoCatalog(mappedItems: InventoryItem[]): Promise<InventoryItem[]> {
    const pending = await getAllPendingProducts();
    const pendingAsItems: InventoryItem[] = pending.map((p) => ({
        id: `pending-${p.localId}`,
        sku: p.payload.sku,
        barcode: p.payload.barcode ?? undefined,
        name: p.payload.name,
        category: p.payload.category_id || 'General',
        subcategoryId: p.payload.subcategory_id || undefined,
        unit: p.payload.unit || 'pcs',
        onHand: 0,
        available: 0,
        reserved: 0,
        inTransit: 0,
        damaged: 0,
        costPrice: p.payload.cost_price ?? 0,
        retailPrice: p.payload.retail_price ?? 0,
        reorderPoint: p.payload.reorder_point ?? 10,
        imageUrl: undefined,
        description: p.payload.description ?? undefined,
        warehouseStock: {},
    }));
    return [...mappedItems, ...pendingAsItems];
}

const MIRROR_FRESH_MS = 3 * 60_000;
const API_DEFER_AFTER_MIRROR_MS = 2_500;
const BACKGROUND_API_REFRESH_MS = 90_000;

export const InventoryProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const { isAuthenticated, user } = useAuth();
    const { pathname } = useLocation();
    /** Tenant id for which initial catalog hydration finished (mirror or API). */
    const catalogHydratedTenantRef = useRef<string | null>(null);
    const catalogFetchInFlightRef = useRef(false);
    const lastCatalogTenantRef = useRef<string | null>(null);
    const lastMirrorReloadAtRef = useRef(0);
    /** Bumped on sign-out, tenant switch and unmount: only these abandon a catalog load (not a route change). */
    const catalogGenRef = useRef(0);
    const refreshInFlightRef = useRef<Promise<void> | null>(null);
    const lastRefreshAtRef = useRef(0);
    const MIN_REFRESH_INTERVAL_MS = 30_000;
    const MIRROR_RELOAD_MIN_MS = 12_000;
    const LARGE_CATALOG_THRESHOLD = 200;
    const backgroundApiTimerRef = useRef<number | undefined>(undefined);
    const [catalogReady, setCatalogReady] = useState(false);

    const applyCatalogItems = useCallback((next: InventoryItem[]) => {
        if (next.length >= LARGE_CATALOG_THRESHOLD) {
            startTransition(() => setItems(next));
        } else {
            setItems(next);
        }
    }, []);

    const applySaleStockDeductions = useCallback((
        sold: { productId: string; quantity: number }[],
        branchId?: string | null
    ) => {
        if (!sold.length) return;
        const soldMap = new Map<string, number>();
        for (const line of sold) {
            soldMap.set(line.productId, (soldMap.get(line.productId) ?? 0) + line.quantity);
        }
        startTransition(() => {
            setItems((prev) =>
                prev.map((item) => {
                    const qty = soldMap.get(item.id);
                    if (!qty) return item;
                    const next: InventoryItem = {
                        ...item,
                        onHand: Math.max(0, item.onHand - qty),
                        available: Math.max(0, item.available - qty),
                        sellableOnHand: Math.max(0, (item.sellableOnHand ?? item.available) - qty),
                    };
                    const whId = resolvePosWarehouseWithStock(item, branchId);
                    if (whId && item.warehouseSellable?.[whId] != null) {
                        next.warehouseSellable = {
                            ...item.warehouseSellable,
                            [whId]: Math.max(0, item.warehouseSellable[whId] - qty),
                        };
                    }
                    if (whId && item.warehouseStock?.[whId] != null) {
                        next.warehouseStock = {
                            ...item.warehouseStock,
                            [whId]: Math.max(0, item.warehouseStock[whId] - qty),
                        };
                    }
                    return next;
                })
            );
        });
    }, []);

    const reloadFromLocalMirror = useCallback(async (source: string) => {
        const tenantId = user?.tenantId ?? (typeof localStorage !== 'undefined' ? localStorage.getItem('tenant_id') : null);
        if (!tenantId) return;
        debugTrace('catalog:idb-reload:start', { source });
        perfMark(`catalog:idb-reload:${source}`);
        const mirrorOk = syncMirrorAllowed() && (await isOfflineMirrorForTenant(tenantId));
        if (!mirrorOk) return;
        const localRows = await getAllLocalSkus();
        if (!localRows.length) return;
        debugTrace('catalog:idb-reload:rows', { source, count: localRows.length });
        const mapped = await mapRowsInChunks(localRows, mapSkuRowToInventoryItem, 100, `idb-map:${source}`);
        applyCatalogItems(await mergePendingIntoCatalog(mapped));
        perfMeasure(`catalog:idb-reload:${source}`, `catalog:idb-reload:${source}`);
    }, [user?.tenantId, applyCatalogItems]);

    /** Merge delta SKU rows into in-memory catalog (avoids full IDB reload after large sync deltas). */
    const patchCatalogFromDelta = useCallback(async (rows: Record<string, unknown>[], source: string) => {
        if (!rows.length) return;
        debugTrace('catalog:delta-patch:start', { source, count: rows.length });
        perfMark(`catalog:delta-patch:${source}`, { count: rows.length });
        const mapped = await mapRowsInChunks(rows, mapSkuRowToInventoryItem, 100, `delta-map:${source}`);
        const patchById = new Map(mapped.map((item) => [item.id, item]));
        startTransition(() => {
            setItems((prev) => {
                if (prev.length === 0) return mapped;
                const seen = new Set<string>();
                const next = prev.map((item) => {
                    const patched = patchById.get(item.id);
                    if (patched) seen.add(item.id);
                    return patched ?? item;
                });
                for (const item of mapped) {
                    if (!seen.has(item.id)) next.push(item);
                }
                return next;
            });
        });
        perfMeasure(`catalog:delta-patch:${source}`, `catalog:delta-patch:${source}`, { patched: mapped.length });
        debugTrace('catalog:delta-patch:done', { source, patched: mapped.length });
    }, []);
    const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
    const [items, setItems] = useState<InventoryItem[]>([]);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [movements, setMovements] = useState<StockMovement[]>([]);
    const [adjustments, setAdjustments] = useState<StockAdjustment[]>([]);
    const [transfers, setTransfers] = useState<StockTransfer[]>([]);

    React.useEffect(() => {
        if (!isAuthenticated) {
            catalogGenRef.current += 1;
            setMovements([]);
            catalogHydratedTenantRef.current = null;
            catalogFetchInFlightRef.current = false;
            lastCatalogTenantRef.current = null;
            setCatalogReady(false);
            return;
        }
        const tenantId = user?.tenantId ?? null;
        if (tenantId && lastCatalogTenantRef.current && lastCatalogTenantRef.current !== tenantId) {
            catalogGenRef.current += 1;
            setMovements([]);
            catalogHydratedTenantRef.current = null;
            catalogFetchInFlightRef.current = false;
            setCatalogReady(false);
            setItems([]);
            setWarehouses([]);
        }
        lastCatalogTenantRef.current = tenantId;
        if (!routeNeedsCatalog(pathname)) return;
        if (tenantId && catalogHydratedTenantRef.current === tenantId) return;
        if (catalogFetchInFlightRef.current) return;

        // Guard BEFORE the async timer fires so re-navigation during a slow obo fetch
        // doesn't start a second concurrent fetch (large catalogs take 10-20 s).
        catalogFetchInFlightRef.current = true;
        // Leaving the route must not abandon the load: the in-flight flag would stay set and the catalog POS sells
        // from would stay empty for the rest of the session (UAT: new SKU never appeared in POS).
        const gen = catalogGenRef.current;
        const cancelled = () => catalogGenRef.current !== gen;
        let started = false;
        const startDelayMs = pathname === '/pos' ? 80 : 350;

        const markCatalogHydrated = () => {
            if (tenantId) catalogHydratedTenantRef.current = tenantId;
            setCatalogReady(true);
            catalogFetchInFlightRef.current = false;
            debugTrace('catalog:hydrated', { tenantId, pathname });
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('myshop:catalog:hydrated', { detail: { tenantId } }));
            }
        };

        const fetchFromApi = async (source: string) => {
            if (cancelled()) return;
            perfMark(`catalog:api:${source}`);
            const [warehousesList, skuPack] = await Promise.all([
                shopApi.getWarehouses(),
                shopApi.getInventorySkus({ page: 1, limit: 10000, forPos: true }),
            ]);
            if (cancelled()) return;

            const whs: Warehouse[] = warehousesList.map((w: any) => ({
                id: w.id,
                name: w.name,
                code: w.code,
                location: w.location || 'Main',
            }));
            setWarehouses(whs);

            let mappedItems = await mapRowsInChunks(
                skuPack.items || [],
                mapSkuRowToInventoryItem,
                100,
                `api-map:${source}`
            );
            if (mappedItems.length === 0) {
                try {
                    const [products, inventory] = await Promise.all([
                        shopApi.getProducts(),
                        shopApi.getInventory(),
                    ]);
                    if (Array.isArray(products) && products.length > 0) {
                        mappedItems = mergeLegacyProductsInventory(products, inventory || []);
                    }
                } catch {
                    /* legacy fallback optional */
                }
            }

            applyCatalogItems(await mergePendingIntoCatalog(mappedItems));
            lastRefreshAtRef.current = Date.now();
            markCatalogHydrated();
            const ms = perfMeasure(`catalog:api:${source}`, `catalog:api:${source}`, {
                rows: mappedItems.length,
                serverMs: (skuPack as { serverMs?: number }).serverMs,
            });
            perfWarn(`catalog:api:${source}`, ms, 5000, { tenantId: user?.tenantId });
        };

        const fetchData = async () => {
            if (cancelled()) {
                catalogFetchInFlightRef.current = false;
                return;
            }

            const mapWarehouseRows = (warehousesList: any[]): Warehouse[] =>
                warehousesList.map((w: any) => ({
                    id: w.id,
                    name: w.name,
                    code: w.code,
                    location: w.location || 'Main',
                }));

            try {
                perfMark('catalog:fetch-start', { pathname, tenantId: user?.tenantId });
                const tenantId = user?.tenantId ?? (typeof localStorage !== 'undefined' ? localStorage.getItem('tenant_id') : null);
                const mirrorOk = tenantId && syncMirrorAllowed() ? await isOfflineMirrorForTenant(tenantId) : false;
                const localRows = mirrorOk ? await getAllLocalSkus() : [];
                const localWhRows = mirrorOk ? await getMirrorWarehouses() : [];
                const hadLocalMirror = localRows.length > 0;

                if (hadLocalMirror) {
                    perfMark('catalog:mirror-hit', { rows: localRows.length });
                    const whLocal = mapWarehouseRows(localWhRows);
                    if (whLocal.length > 0) setWarehouses(whLocal);
                    const mappedLocal = await mapRowsInChunks(localRows, mapSkuRowToInventoryItem, 100, 'mirror-map');
                    applyCatalogItems(await mergePendingIntoCatalog(mappedLocal));
                    perfMeasure('catalog:mirror-ready', 'catalog:mirror-hit', { rows: mappedLocal.length });
                    markCatalogHydrated();

                    if (cancelled()) return;

                    const lastSync = await getSyncMeta('last_delta_sync_at');
                    const mirrorFresh = lastSync && Date.now() - Date.parse(lastSync) < MIRROR_FRESH_MS;
                    if (mirrorFresh) {
                        perfMark('catalog:defer-api', { reason: 'mirror-fresh', lastSync });
                        if (backgroundApiTimerRef.current !== undefined) {
                            window.clearTimeout(backgroundApiTimerRef.current);
                        }
                        backgroundApiTimerRef.current = window.setTimeout(() => {
                            void fetchFromApi('background-fresh').catch(() => {});
                        }, BACKGROUND_API_REFRESH_MS);
                        return;
                    }

                    await new Promise((r) => window.setTimeout(r, API_DEFER_AFTER_MIRROR_MS));
                    if (cancelled()) return;
                }

                await fetchFromApi(hadLocalMirror ? 'after-mirror' : 'cold');
            } catch (error: unknown) {
                console.error('Failed to fetch inventory data:', error);
                if (isRetryableServerOrNetworkError(error)) {
                    try {
                        await reloadFromLocalMirror('fetch-error-fallback');
                        markCatalogHydrated();
                    } catch (e) {
                        console.error('Failed to load offline inventory:', e);
                        catalogFetchInFlightRef.current = false;
                    }
                } else {
                    markCatalogHydrated();
                }
            }
        };

        const timer = window.setTimeout(() => {
            started = true;
            void fetchData();
        }, startDelayMs);

        return () => {
            window.clearTimeout(timer);
            // Not started yet: release the guard so the next catalog route schedules the load again.
            if (!started && catalogGenRef.current === gen) catalogFetchInFlightRef.current = false;
            if (backgroundApiTimerRef.current !== undefined) {
                window.clearTimeout(backgroundApiTimerRef.current);
                backgroundApiTimerRef.current = undefined;
            }
        };
    }, [isAuthenticated, pathname, user?.tenantId, applyCatalogItems, reloadFromLocalMirror]);

    React.useEffect(() => () => {
        catalogGenRef.current += 1;
    }, []);

    /** Always listen for sync-done when authenticated (not only on catalog routes). */
    React.useEffect(() => {
        if (!isAuthenticated) return;
        const onCatalogSyncDone = () => {
            const now = Date.now();
            if (now - lastMirrorReloadAtRef.current < MIRROR_RELOAD_MIN_MS) {
                debugTrace('catalog:sync-done:throttled', { pathname });
                return;
            }
            lastMirrorReloadAtRef.current = now;

            const result = consumeLastCatalogSyncResult();
            debugTrace('catalog:sync-done:event', {
                pathname,
                mode: result?.mode ?? 'unknown',
                skuDeltaCount: result?.skuDeltaCount ?? 0,
                inMemoryItems: items.length,
            });

            if (!result || result.mode === 'skipped' || result.skuDeltaCount === 0) return;

            if (result.mode === 'delta' && result.skuRows.length > 0) {
                void patchCatalogFromDelta(result.skuRows, 'sync-delta');
                return;
            }

            if (result.mode === 'bootstrap') {
                void reloadFromLocalMirror('sync-bootstrap');
            }
        };
        window.addEventListener('myshop:sync:catalog-done', onCatalogSyncDone);
        return () => window.removeEventListener('myshop:sync:catalog-done', onCatalogSyncDone);
    }, [isAuthenticated, pathname, items.length, reloadFromLocalMirror, patchCatalogFromDelta]);

    // NEW: Refresh warehouses function
    const refreshWarehouses = useCallback(async () => {
        try {
            console.log('🔄 [InventoryContext] Refreshing warehouses...');
            const warehousesList = await shopApi.getWarehouses();
            const whs: Warehouse[] = warehousesList.map((w: any) => ({
                id: w.id,
                name: w.name,
                code: w.code,
                location: w.location || 'Main'
            }));
            setWarehouses(whs);
            console.log('✅ [InventoryContext] Warehouses refreshed:', whs);
        } catch (error) {
            console.error('Failed to refresh warehouses:', error);
        }
    }, []);

    const movementRequest = useRef(0);
    const loadMovements = useCallback(async () => {
        const request = ++movementRequest.current;
        const generation = catalogGenRef.current;
        const current = () => generation === catalogGenRef.current && request === movementRequest.current;
        try {
            const movementList = await shopApi.getMovements(undefined, 5000);
            if (current()) setMovements(mapMovementRows(movementList || []));
        } catch (e) {
            if (current() && IS_STANDALONE) setMovements([]);
            console.error('Failed to load inventory movements:', e);
        }
    }, []);

    const refreshItems = useCallback(async (options?: { force?: boolean }) => {
        const force = options?.force ?? false;
        const now = Date.now();
        if (!force && now - lastRefreshAtRef.current < MIN_REFRESH_INTERVAL_MS) {
            return;
        }
        if (refreshInFlightRef.current) {
            return refreshInFlightRef.current;
        }

        const run = async () => {
        try {
            perfMark('catalog:refresh');
            const skuPack = await shopApi.getInventorySkus({
                page: 1,
                limit: 10000,
                forPos: true,
                skipCache: force,
            });
            let mappedItems = await mapRowsInChunks(
                skuPack.items || [],
                mapSkuRowToInventoryItem,
                100,
                'refresh-map'
            );
            if (mappedItems.length === 0) {
                try {
                    const [products, inventory] = await Promise.all([
                        shopApi.getProducts(),
                        shopApi.getInventory(),
                    ]);
                    if (Array.isArray(products) && products.length > 0) {
                        mappedItems = mergeLegacyProductsInventory(products, inventory || []);
                    }
                } catch (fbErr) {
                    console.warn('[InventoryContext] Legacy refresh fallback failed:', fbErr);
                }
            }

            applyCatalogItems(await mergePendingIntoCatalog(mappedItems));
            mappedItems.filter((it) => it.imageUrl).slice(0, 50).forEach((it) => {
                const rel = it.imageUrl!.replace(/^https?:\/\/[^/]+/, '');
                const path = rel.startsWith('/') ? rel : `/${rel}`;
                fetchAndCacheImage(`${getBaseUrl()}${path}`, path).catch(() => {});
            });
            lastRefreshAtRef.current = Date.now();
            setLoadError(null);
            perfMeasure('catalog:refresh', 'catalog:refresh', { rows: mappedItems.length });
        } catch (error: any) {
            console.error('Failed to refresh products:', error);
            setLoadError(String(error?.message ?? error?.error ?? 'The items could not be loaded.'));
            if (isRetryableServerOrNetworkError(error) && syncMirrorAllowed()) {
                try {
                    const localRows = await getAllLocalSkus();
                    if (localRows.length > 0) {
                        const mappedLocal = await mapRowsInChunks(localRows, mapSkuRowToInventoryItem, 100, 'refresh-idb');
                        applyCatalogItems(await mergePendingIntoCatalog(mappedLocal));
                        lastRefreshAtRef.current = Date.now();
                        return;
                    }
                    const pending = await getAllPendingProducts();
                    const pendingAsItems: InventoryItem[] = pending.map((p) => ({
                        id: `pending-${p.localId}`,
                        sku: p.payload.sku,
                        barcode: p.payload.barcode ?? undefined,
                        name: p.payload.name,
                        category: p.payload.category_id || 'General',
                        subcategoryId: p.payload.subcategory_id || undefined,
                        unit: p.payload.unit || 'pcs',
                        onHand: 0,
                        available: 0,
                        reserved: 0,
                        inTransit: 0,
                        damaged: 0,
                        costPrice: p.payload.cost_price ?? 0,
                        retailPrice: p.payload.retail_price ?? 0,
                        reorderPoint: p.payload.reorder_point ?? 10,
                        imageUrl: undefined,
                        warehouseStock: {},
                    }));
                    setItems((prev) => [
                        ...prev.filter((i) => !i.id.startsWith('pending-')),
                        ...pendingAsItems,
                    ]);
                    lastRefreshAtRef.current = Date.now();
                } catch (e) {
                    console.error('Failed to merge pending on refresh error:', e);
                }
            }
        }
        };

        refreshInFlightRef.current = run();
        try {
            await refreshInFlightRef.current;
        } finally {
            refreshInFlightRef.current = null;
        }
    }, []);

    /**
     * Stock changed (a sale, a sales return, a correction, a purchase bill posted / edited / deleted here or on another PC): reload the catalog
     * POS and Items sell from, NOW. 1.2.14: this used to react only to `inventory_updated`, which the server never sends for a return, and
     * POSContext added a fixed 15 s wait on top, so a return's stock showed up late. It now follows the shop's shared change events
     * (services/shopDataEvents): stock-changing events reload at once (single-flight, one trailing re-run for changes that arrive mid-refresh);
     * the server's generic "something was posted" event (purchases, expenses ...) is merged into one reload after a quiet second.
     */
    React.useEffect(() => {
        if (!isAuthenticated) return;
        const reload = createCoalescedRunner(async () => {
            if (catalogHydratedTenantRef.current == null) return; // not loaded yet: the first load reads the current stock
            const busy = refreshInFlightRef.current !== null; // a refresh that started before this change may be carrying old stock
            await refreshItems({ force: true });
            if (busy) await refreshItems({ force: true });
        });
        let quiet: number | undefined;
        const offStock = onShopData(STOCK_EVENTS, (d) => {
            // a sale THIS PC just rang already deducted its stock locally (applySaleStockDeductions); the server's echo reconciles it
            if (d.type === 'sale_created' && d.source === 'local') return;
            reload();
        });
        const offGeneric = onShopData([GENERIC_CHANGE_EVENT], () => {
            if (quiet !== undefined) window.clearTimeout(quiet);
            quiet = window.setTimeout(() => { quiet = undefined; reload(); }, 1000);
        });
        // WP-06: after the MyShop service was unreachable, stock may have changed elsewhere (another counter).
        const onReconnected = () => reload();
        window.addEventListener('app:reconnected', onReconnected);
        return () => {
            if (quiet !== undefined) window.clearTimeout(quiet);
            offStock();
            offGeneric();
            window.removeEventListener('app:reconnected', onReconnected);
        };
    }, [isAuthenticated, refreshItems]);

    React.useEffect(() => {
        const runSync = async () => {
            const result = await processPendingProductQueue();
            if (result.succeeded > 0) await refreshItems({ force: true });
        };
        const unsub = subscribeToOnline(runSync);
        let timer: number | undefined;
        if (canReachServer()) {
            timer = window.setTimeout(() => {
                void runSync();
            }, 10_000);
        }
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
            unsub();
        };
    }, [refreshItems]);

    const updateStock = useCallback(async (
        itemId: string,
        warehouseId: string,
        delta: number,
        type: any,
        referenceId: string,
        notes?: string, expectedOnHand?:number,firstLot?:string
    ) => {
        try {
            await shopApi.adjustInventory({
                productId: itemId,
                warehouseId,
                quantity: delta,
                type,
                referenceId,expectedOnHand,firstLot,
                reason: notes
            });

            // Reload durable quantities, expiry and references. Never add a delta twice after retry.
            await Promise.allSettled([refreshItems({force:true}),loadMovements()]);
        } catch (error) {
            console.error('Failed to update stock:', error);
            throw error;
        }
    }, [refreshItems,loadMovements]);

    const addItem = useCallback(async (item: InventoryItem, imageFile?: File) => {
        const payload: PendingProductPayload = {
            sku: item.sku,
            barcode: item.barcode || null,
            name: item.name,
            category_id: item.category === 'General' ? null : item.category,
            subcategory_id:
                item.category !== 'General' && item.subcategoryId ? item.subcategoryId : null,
            retail_price: item.retailPrice,
            cost_price: item.costPrice,
            tax_rate: item.taxRate ?? 0,
            unit: item.unit,
            reorder_point: item.reorderPoint,
            description: item.description || null,
            brand: item.brand ?? null,
            brand_id: item.brandId ?? null,
            weight: item.weight ?? null,
            weight_unit: item.weightUnit ?? null,
            size: item.size ?? null,
            color: item.color ?? null,
            material: item.material ?? null,
            origin_country: item.originCountry ?? null,
            attributes: item.attributes ?? null,
        };

        const saveOfflineAndReturn = async (): Promise<InventoryItem> => {
            let localImageId: string | undefined;
            if (imageFile) {
                localImageId = await saveLocalImageBlob(imageFile);
            }
            await addPendingProduct({ ...payload, localImageId });
            const placeholder = { ...item, id: `pending-${Date.now()}` };
            setItems(prev => [...prev, placeholder]);
            return placeholder;
        };

        // Simple / Network (Option A): the product is created on the server or not at all; never kept in the browser.
        if (!isOnline() && writeQueueAllowed()) {
            try {
                const placeholder = await saveOfflineAndReturn();
                return placeholder;
            } catch (e) {
                console.error('Failed to save SKU offline:', e);
                alert('Could not save product locally. Please try again.');
                throw e;
            }
        }

        try {
            const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null;
            if (!token || token.trim() === '') {
                alert('Please log in to create products. Your session may have expired.');
                throw new Error('No authentication token');
            }

            let imageRelPath: string | undefined;
            try {
                if (imageFile) {
                    const uploadRes = await shopApi.uploadImage(imageFile);
                    imageRelPath = uploadRes.imageUrl || undefined;
                }
            } catch (uploadErr: any) {
                if (!writeQueueAllowed()) throw notRecorded(uploadErr);
                if (isRetryableServerOrNetworkError(uploadErr)) {
                    const placeholder = await saveOfflineAndReturn();
                    alert('Product saved locally. It will sync to the cloud when the server is available.');
                    return placeholder;
                }
                throw uploadErr;
            }

            const imageUrlForDb = imageRelPath ?? item.imageUrl;

            try {
                const createRes = await withRetries(() =>
                    shopApi.createProduct({
                        ...payload,
                        image_url: imageUrlForDb,
                        mobile_description: payload.description || undefined,
                    })
                );
                const legacy = createRes as ProductApiResult & { id?: string };
                const newId = (legacy.data?.id as string | undefined) ?? legacy.id;
                if (!createRes.success || !newId) {
                    const msg = createRes.message || 'Failed to save product';
                    showAppToast(msg, 'error');
                    throw new Error(msg);
                }

                const verifyRes = await withRetries(() => shopApi.getProduct(newId));
                if (!verifyRes.success || !verifyRes.data) {
                    showAppToast('Data not saved. Please retry.', 'error');
                    throw new Error('Post-save verification failed');
                }

                await refreshItems({ force: true });
                return mapServerProductToItem(verifyRes.data);
            } catch (createErr: any) {
                if (!writeQueueAllowed()) throw notRecorded(createErr);
                if (isRetryableServerOrNetworkError(createErr)) {
                    const placeholder = await saveOfflineAndReturn();
                    alert('Product saved locally. It will sync to the cloud when the server is available.');
                    return placeholder;
                }
                throw createErr;
            }
        } catch (error: any) {
            console.error("Failed to create product:", error);
            const status = error?.status;
            const msg = error?.error || error?.message || (typeof error === 'string' ? error : 'Check your SKU uniqueness or category.');
            if (status === 401 || /authentication token|session.*expired|not logged in/i.test(String(msg))) {
                alert('Session expired or not logged in. Please log in again to create products.');
            } else if (!String(msg).includes('Post-save verification')) {
                showAppToast(`Failed to save SKU: ${msg}`, 'error');
            }
            throw error;
        }
    }, [refreshItems]);

    const updateItem = useCallback(async (id: string, updates: Partial<InventoryItem>) => {
        try {
            const payload: any = {};
            if (updates.name !== undefined) payload.name = updates.name;
            if (updates.sku !== undefined) payload.sku = updates.sku;
            if (updates.barcode !== undefined) payload.barcode = updates.barcode;
            if (updates.category !== undefined) {
                payload.category_id = updates.category === 'General' ? null : updates.category;
                if (updates.category === 'General') {
                    payload.subcategory_id = null;
                }
            }
            if (updates.subcategoryId !== undefined) {
                if (updates.category === 'General') {
                    payload.subcategory_id = null;
                } else {
                    payload.subcategory_id = updates.subcategoryId || null;
                }
            }
            if (updates.retailPrice !== undefined) payload.retail_price = updates.retailPrice;
            if (updates.costPrice !== undefined) payload.cost_price = updates.costPrice;
            if (updates.taxRate !== undefined) payload.tax_rate = updates.taxRate;
            if (updates.unit) payload.unit = updates.unit;
            if (updates.reorderPoint !== undefined) payload.reorder_point = updates.reorderPoint;
            if (updates.imageUrl !== undefined) payload.image_url = updates.imageUrl;
            if (updates.description !== undefined) payload.mobile_description = updates.description;
            if (updates.salesDeactivated !== undefined) payload.sales_deactivated = updates.salesDeactivated;
            if (updates.brand !== undefined) payload.brand = updates.brand || null;
            if (updates.brandId !== undefined) payload.brand_id = updates.brandId || null;
            if (updates.weight !== undefined) payload.weight = updates.weight;
            if (updates.weightUnit !== undefined) payload.weight_unit = updates.weightUnit;
            if (updates.size !== undefined) payload.size = updates.size;
            if (updates.color !== undefined) payload.color = updates.color;
            if (updates.material !== undefined) payload.material = updates.material;
            if (updates.originCountry !== undefined) payload.origin_country = updates.originCountry;
            if (updates.attributes !== undefined) payload.attributes = updates.attributes;

            const updateRes = await withRetries(() => shopApi.updateProduct(id, payload));
            if (!updateRes.success) {
                throw new Error(updateRes.message || 'Failed to update product');
            }

            const verifyRes = await withRetries(() => shopApi.getProduct(id));
            if (!verifyRes.success || !verifyRes.data) {
                showAppToast('Data not saved. Please retry.', 'error');
                throw new Error('Post-save verification failed');
            }

            await refreshItems({ force: true });
        } catch (error: any) {
            console.error("Failed to update product:", error);
            const msg = error?.error || error?.message || 'Update failed';
            if (!String(msg).includes('Post-save verification')) {
                showAppToast(String(msg), 'error');
            }
            throw error;
        }
    }, [refreshItems]);

    const deleteItem = useCallback(async (id: string) => {
        if (id.startsWith('pending-')) {
            throw new Error('Cannot delete a product that has not been synced to the server yet.');
        }
        try {
            await shopApi.deleteProduct(id);
            await refreshItems({ force: true });
        } catch (error: any) {
            const msg = error?.error ?? error?.message ?? '';
            const msgStr = String(msg);
            const defaultMsg = 'This SKU cannot be deleted. Clear inventory and ensure it is not used in any sales or procurement transactions.';
            throw new Error(typeof msg === 'string' && msg.length > 0 ? msg : defaultMsg);
        }
    }, [refreshItems]);

    const requestTransfer = useCallback(async (transfer: Omit<StockTransfer, 'id' | 'timestamp' | 'status'>, key?: string) => {
        const id = key || crypto.randomUUID();
        // uat.32: the server moves both legs at once (the source used to lose the units and the destination never got them).
        for (const [i, item] of transfer.items.entries()) {
            await shopApi.adjustInventory({
                productId: item.itemId,
                warehouseId: transfer.sourceWarehouseId,
                destinationWarehouseId: transfer.destinationWarehouseId,
                quantity: item.quantity,
                type: 'Transfer',
                referenceId: transfer.items.length > 1 ? `${id}-${i}` : id,
                reason: transfer.notes ? `Transfer: ${transfer.notes}` : 'Transfer',
            });
        }
        setTransfers(prev => [{ ...transfer, id, timestamp: new Date().toISOString(), status: 'Received' }, ...prev]);
        await Promise.allSettled([refreshItems({ force: true }), loadMovements()]);
    }, [refreshItems, loadMovements]);

    const approveAdjustment = useCallback((adjustmentId: string) => {
        setAdjustments(prev => prev.map(adj => {
            if (adj.id === adjustmentId) {
                updateStock(adj.itemId, adj.warehouseId, adj.type === 'Increase' ? adj.quantity : -adj.quantity, 'Adjustment', adj.id, adj.reasonCode);
                return { ...adj, status: 'Approved', approvedBy: 'supervisor-1' };
            }
            return adj;
        }));
    }, [updateStock]);

    const lowStockItems = useMemo(() =>
        items.filter(item => item.onHand <= item.reorderPoint),
        [items]);

    const totalInventoryValue = useMemo(() =>
        items.reduce((sum, item) => sum + (item.onHand * item.costPrice), 0),
        [items]);

    const value = useMemo(() => ({
        items,
        warehouses,
        movements,
        adjustments,
        transfers,
        addItem,
        updateItem,
        deleteItem,
        updateStock,
        requestTransfer,
        approveAdjustment,
        refreshWarehouses,
        refreshItems,
        applySaleStockDeductions,
        catalogReady,
        loadMovements,
        lowStockItems,
        totalInventoryValue,
        loadError
    }), [loadError, items, warehouses, movements, adjustments, transfers, addItem, updateItem, deleteItem, updateStock, requestTransfer, approveAdjustment, refreshWarehouses, refreshItems, applySaleStockDeductions, catalogReady, loadMovements, lowStockItems, totalInventoryValue]);

    return <InventoryContext.Provider value={value}>{children}</InventoryContext.Provider>;
};

export const useInventory = () => {
    const context = useContext(InventoryContext);
    if (!context) throw new Error('useInventory must be used within an InventoryProvider');
    return context;
};
