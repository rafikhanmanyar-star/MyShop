import {allowedFund,fundingPredicate,type ReservedFunds} from './fundingGuard.js';
import { verifiedPosContact } from './verifiedBuyer.js';
import { allocateSplit } from '../shared/splitTender.js';
import { isCloud as hostedEdition } from '../config/edition.js';
import { CashDrawerRefused, counterCashRuleApplies, openDay, resolveCounterDrawer, saleCashAmount } from './cashDrawer.js';
import { routeJournalToSafe } from './safeCash.js';
import { checkSaleTax } from './salesTaxService.js';
import { bumpHeld, findHeld, heldRefusal, heldSaleReviewOn, HOLD_CODES, isOfflineReplay, recordHeld } from './heldSalesService.js';
import { randomUUID } from 'node:crypto';
import { getDatabaseService } from './databaseService.js';
import { addDaysYmd, calendarDayBoundsForTenant, resolveTenantTimezone, tenantTodayYmd } from '../utils/shopTimezone.js';
import { getCategoryService } from './categories/categoryService.js';
import { readCoordinate } from '../utils/plainErrors.js';
import { fetchSaleLineCategorySnapshot } from './categories/categorySnapshot.js';
import { resolveCategoryRef } from './categories/categoryRefs.js';
import { invalidateBranchGeoCache } from './mobileOrderBranchRouting.js';
import { getAccountingService } from './accountingService.js';
import { netWithCorrections } from './corrections/reportFilters.js';
import { notifyDailyReportUpdated } from './dailyReportNotify.js';
import { getInventorySkuList, inventoryListVersion, invalidateInventorySkuListCache, storeInventorySkuList } from './inventorySkuListCache.js';
import { getCachedOverview, invalidateDashboardOverview, overviewVersion, storeOverview } from './dashboardOverviewCache.js';
import { insertSystemLog } from './systemLogService.js';
import { COA } from '../constants/accountCodes.js';
import { fetchUnitCostForProduct } from '../utils/productUnitCost.js';
import { parsePakistanMobile, pakistanMobileDigitsToE164 } from '../utils/pakistanMobile.js';
import {
  deductInventoryFefo,
  getSellableQuantityForWarehouse,
  insertReturnRestockBatch,
  resolveWarehouseForSaleDeduction,
} from './inventoryBatchService.js';
import {
  clampHomePromoIntervalSeconds,
  homePromoSlidesToStoredJson,
  parseHomePromoSlides,
  preserveHomePromoSlidesStored,
} from './homePromoSlides.js';

export { parseHomePromoSlides } from './homePromoSlides.js';

/** Strip absolute URLs (e.g. http://localhost:3001/uploads/...) to relative paths for DB storage. */
function normalizeImageUrl(url: string | null | undefined): string | null {
  if (!url || !url.trim()) return null;
  const trimmed = url.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try { return new URL(trimmed).pathname; } catch { return trimmed; }
  }
  return trimmed;
}

function trimTextField(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s || null;
}

/**
 * Resolves the free-text Brand field to shop_brands.id (for mobile / POS filter wiring).
 * Creates a shop_brands row on first use if none matches by case-insensitive name.
 */
export async function resolveOrCreateShopBrandId(
  client: { query: (sql: string, params?: unknown[]) => Promise<any[]> },
  tenantId: string,
  brandText: string | null | undefined
): Promise<string | null> {
  const b = trimTextField(brandText);
  if (!b) return null;
  const found = await client.query(
    `SELECT id FROM shop_brands WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2::text)) LIMIT 1`,
    [tenantId, b]
  );
  if (found.length > 0) return found[0].id;
  try {
    const ins = await client.query(
      `INSERT INTO shop_brands (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tenantId, b]
    );
    return ins[0]?.id ?? null;
  } catch (e: any) {
    if (e.code === '23505') {
      const again = await client.query(
        `SELECT id FROM shop_brands WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2::text)) LIMIT 1`,
        [tenantId, b]
      );
      return again[0]?.id ?? null;
    }
    throw e;
  }
}

/** Parses weight; empty clears. Throws if non-numeric when a value is provided. */
function parseProductWeight(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : parseFloat(String(val).trim());
  if (!Number.isFinite(n)) throw new Error('Weight must be numeric.');
  return n;
}

function normalizeProductAttributesInput(val: unknown): Record<string, string | number | boolean> {
  if (val === null || val === undefined || val === '') return {};
  let raw: unknown = val;
  if (typeof val === 'string') {
    try {
      raw = JSON.parse(val);
    } catch {
      throw new Error('Invalid attributes JSON.');
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Attributes must be a JSON object.');
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    }
  }
  return out;
}

// The inventory-list and Dashboard-overview caches live in their own modules (cleared centrally after every committed change).
export { invalidateInventorySkuListCache };

/** Posting a held offline sale (see heldSalesService). */
export interface HeldPosting {
  heldId: string;
  mode: 'closed_shift' | 'drawer' | 'safe' | 'no_cash';
  ownerId: string;
  shiftId: string | null;
  note: string | null;
  rungAt: string | Date | null;
  inTransaction: (client: any, saleId: string) => Promise<void>;
}

export interface ShopSale {
  id?: string;
  branchId?: string | null;
  terminalId?: string | null;
  userId?: string | null;
  /** The signed-in user's role (set by the route from the session). */
  userRole?: string | null;
  /** The shift the client rang the sale in: a request only, checked on the server (UAT F11). */
  shiftId?: string | null;
  customerId?: string | null;
  loyaltyMemberId?: string | null;
  saleNumber: string;
  subtotal: number;
  taxTotal: number;
  discountTotal: number;
  grandTotal: number;
  totalPaid: number;
  changeDue: number;
  paymentMethod: string;
  paymentDetails: any;
  items: ShopSaleItem[];
}

export interface ShopSaleItem {
  productId: string;
  quantity: number;
  unitPrice: number;
  taxAmount: number;
  discountAmount: number;
  subtotal: number;
  /** Set server-side at sale time; used for COGS so later product cost edits do not change posted amounts. */
  unitCostAtSale?: number;
}

export class ShopService {
  private db = getDatabaseService();

  // --- Branch Methods ---
  async getBranches(tenantId: string) {
    const branches = await this.db.query('SELECT * FROM shop_branches WHERE tenant_id = $1 ORDER BY name ASC', [tenantId]);
    if (!hostedEdition() && branches.length === 0) {
      const branchId = await this.createBranch(tenantId, {
        name: 'Main Store',
        code: 'MAIN',
        type: 'Flagship',
        location: 'Head Office',
        timezone: 'GMT+5'
      });
      return this.db.query('SELECT * FROM shop_branches WHERE id = $1 AND tenant_id = $2', [branchId, tenantId]);
    }
    return branches;
  }

  async createBranch(tenantId: string, data: any) {
    return this.db.transaction(async (client) => {
      const managerName = data.managerName || data.manager || 'Branch Manager';
      const contactNo = data.contactNo || data.contact || '';
      const branchCode = data.code || `BR-${Date.now().toString().slice(-4)}`;

      // uat.29 R-4: checked before any write
      const lat = readCoordinate(data.latitude, 'lat') ?? null;
      const lng = readCoordinate(data.longitude, 'lng') ?? null;
      const addr =
        data.address !== undefined && data.address !== null
          ? String(data.address).trim() || null
          : null;

      const maxDel =
        data.max_delivery_distance_km !== undefined && data.max_delivery_distance_km !== null && data.max_delivery_distance_km !== ''
          ? Number(data.max_delivery_distance_km)
          : null;
      const branchActive =
        data.is_active === undefined || data.is_active === null ? true : Boolean(data.is_active);

      // A branch owns the warehouse with the same id. If a warehouse with this code already exists
      // and no branch owns it (e.g. the first product created "Main Warehouse"/MAIN before the default
      // branch was provisioned), the branch adopts it instead of failing on (tenant_id, code) — so
      // stock already received stays where the branch sells from.
      const orphanWh = await client.query(
        `SELECT w.id FROM shop_warehouses w
          WHERE w.tenant_id = $1 AND w.code = $2
            AND NOT EXISTS (SELECT 1 FROM shop_branches b WHERE b.id = w.id)
          LIMIT 1`,
        [tenantId, branchCode]
      );
      const adoptWarehouseId: string | null = orphanWh[0]?.id ?? null;

      const res = await client.query(`
        INSERT INTO shop_branches (
          id, tenant_id, name, code, type, region,
          manager_name, contact_no, timezone, open_time, close_time, location, slug,
          latitude, longitude, address, max_delivery_distance_km, is_active
        ) VALUES ($18, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        RETURNING id
      `, [
        tenantId, data.name, branchCode, data.type || 'Express', data.region || '',
        managerName, contactNo, data.timezone || 'GMT+5',
        data.openTime || '09:00', data.closeTime || '21:00', data.location || '',
        data.slug || null,
        Number.isFinite(lat as number) ? lat : null,
        Number.isFinite(lng as number) ? lng : null,
        addr,
        Number.isFinite(maxDel as number) && (maxDel as number) > 0 ? maxDel : null,
        branchActive,
        adoptWarehouseId ?? randomUUID(),
      ]);

      const branchId = res[0].id;
      invalidateBranchGeoCache(tenantId);

      await client.query(`
        INSERT INTO shop_terminals (tenant_id, branch_id, name, code)
        VALUES ($1, $2, 'Main Terminal', $3)
      `, [tenantId, branchId, `T-${branchCode}-01`]);

      if (!adoptWarehouseId) {
        await client.query(`
          INSERT INTO shop_warehouses (id, tenant_id, name, code, location)
          VALUES ($1, $2, $3, $4, $5)
        `, [branchId, tenantId, data.name, branchCode, data.location || 'Store']);
      }

      return branchId;
    });
  }

  async updateBranch(tenantId: string, branchId: string, data: any) {
    return this.db.transaction(async (client) => {
      const managerName = data.managerName || data.manager;
      const contactNo = data.contactNo || data.contact;
      const slugVal = data.slug !== undefined ? (data.slug === '' ? null : data.slug) : undefined;

      if (slugVal !== undefined) {
        const slugToUse = slugVal === null ? null : String(slugVal).toLowerCase().trim().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').substring(0, 50) || null;
        if (slugToUse && !/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(slugToUse)) {
          throw new Error('Invalid slug format. Use lowercase letters, numbers, and hyphens (3-50 chars).');
        }
        const existing = await client.query(
          'SELECT id, tenant_id FROM shop_branches WHERE slug = $1 AND id != $2',
          [slugToUse, branchId]
        );
        if (existing.length > 0) {
          const other = existing[0];
          if (other.tenant_id === tenantId) {
            // Same tenant: transfer slug from the other branch to this one (so this branch gets the URL)
            await client.query(
              'UPDATE shop_branches SET slug = NULL, updated_at = NOW() WHERE id = $1 AND tenant_id = $2',
              [other.id, tenantId]
            );
          } else {
            throw new Error('This shop URL is already taken by another store. Please choose another.');
          }
        }
        await client.query(
          'UPDATE shop_branches SET slug = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3',
          [slugToUse, branchId, tenantId]
        );
      }

      const latU = readCoordinate(data.latitude, 'lat') ?? null; // uat.29 R-4
      const lngU = readCoordinate(data.longitude, 'lng') ?? null;
      const addrU =
        data.address !== undefined && data.address !== null ? String(data.address).trim() || null : null;

      await client.query(`
        UPDATE shop_branches
        SET name = COALESCE($1, name), code = COALESCE($2, code), type = COALESCE($3, type),
            region = COALESCE($4, region), manager_name = COALESCE($5, manager_name),
            contact_no = COALESCE($6, contact_no), timezone = COALESCE($7, timezone),
            open_time = COALESCE($8, open_time), close_time = COALESCE($9, close_time),
            location = COALESCE($10, location), status = COALESCE($11, status),
            latitude = COALESCE($12, latitude), longitude = COALESCE($13, longitude),
            address = COALESCE($14, address), updated_at = NOW()
        WHERE id = $15 AND tenant_id = $16
      `, [
        data.name, data.code, data.type, data.region, managerName, contactNo,
        data.timezone, data.openTime, data.closeTime, data.location, data.status,
        Number.isFinite(latU as number) ? latU : null,
        Number.isFinite(lngU as number) ? lngU : null,
        addrU,
        branchId, tenantId
      ]);

      if (data.max_delivery_distance_km !== undefined || data.is_active !== undefined) {
        const parts: string[] = [];
        const vals: any[] = [];
        let pi = 1;
        if (data.max_delivery_distance_km !== undefined) {
          const raw = data.max_delivery_distance_km;
          const n =
            raw === '' || raw === null
              ? null
              : Number(raw);
          const store =
            n === null || !Number.isFinite(n)
              ? null
              : n > 0
                ? n
                : null;
          parts.push(`max_delivery_distance_km = $${pi++}`);
          vals.push(store);
        }
        if (data.is_active !== undefined) {
          parts.push(`is_active = $${pi++}`);
          vals.push(Boolean(data.is_active));
        }
        vals.push(branchId, tenantId);
        await client.query(
          `UPDATE shop_branches SET ${parts.join(', ')}, updated_at = NOW() WHERE id = $${pi} AND tenant_id = $${pi + 1}`,
          vals
        );
      }

      invalidateBranchGeoCache(tenantId);
      return branchId;
    });
  }

  /** Resolve branch by globally unique slug (for mobile QR URL). */
  async getBranchBySlug(slug: string): Promise<{
    id: string;
    tenant_id: string;
    name: string;
    code: string;
    location: string;
    slug: string | null;
    latitude: number | null;
    longitude: number | null;
    address: string | null;
  } | null> {
    const { normalizeShopSlugForLookup } = await import('../utils/shopSlug.js');
    const key = normalizeShopSlugForLookup(slug);
    if (!key) return null;
    const rows = await this.db.query(
      `SELECT id, tenant_id, name, code, location, slug,
              latitude, longitude, address
       FROM shop_branches
       WHERE slug IS NOT NULL
         AND LOWER(TRIM(CAST(slug AS TEXT))) = $1
         AND COALESCE(is_active, TRUE) = TRUE`,
      [key]
    );
    if (rows.length === 0) return null;
    const r = rows[0] as any;
    return {
      ...r,
      latitude: r.latitude != null ? parseFloat(r.latitude) : null,
      longitude: r.longitude != null ? parseFloat(r.longitude) : null,
    };
  }

  /** Check if a branch can be deleted: no transactions, no linked terminals, no inventory in its warehouse. */
  async getBranchDeleteStatus(tenantId: string, branchId: string): Promise<{
    canDelete: boolean;
    hasTransactions: boolean;
    terminalCount: number;
    hasInventory: boolean;
    message?: string;
  }> {
    const [salesCount] = await this.db.query(
      'SELECT COUNT(*)::int AS c FROM shop_sales WHERE tenant_id = $1 AND branch_id = $2',
      [tenantId, branchId]
    );
    const [mobileCount] = await this.db.query(
      'SELECT COUNT(*)::int AS c FROM mobile_orders WHERE tenant_id = $1 AND branch_id = $2',
      [tenantId, branchId]
    );
    const hasTransactions = (salesCount?.c ?? 0) > 0 || (mobileCount?.c ?? 0) > 0;

    const terminals = await this.db.query(
      'SELECT id FROM shop_terminals WHERE tenant_id = $1 AND branch_id = $2',
      [tenantId, branchId]
    );
    const terminalCount = terminals.length;

    // Branch's warehouse uses id = branchId when created with the branch
    const [inv] = await this.db.query(
      `SELECT 1 FROM shop_inventory i
       JOIN shop_warehouses w ON i.warehouse_id = w.id AND w.tenant_id = $1
       WHERE i.tenant_id = $1 AND i.warehouse_id = $2 AND (i.quantity_on_hand > 0 OR i.quantity_reserved > 0)
       LIMIT 1`,
      [tenantId, branchId]
    );
    const hasInventory = !!inv;

    const canDelete = !hasTransactions && terminalCount === 0 && !hasInventory;
    let message: string | undefined;
    if (hasTransactions) message = 'This branch has sales or orders. Branches with transactions cannot be deleted.';
    else if (terminalCount > 0) message = `Delete the ${terminalCount} terminal(s) linked to this branch first.`;
    else if (hasInventory) message = 'Move or clear all inventory in this branch\'s warehouse before deleting the branch.';

    return { canDelete, hasTransactions, terminalCount, hasInventory, message };
  }

  /** Delete a branch. Fails if there are transactions, linked terminals, or inventory. */
  async deleteBranch(tenantId: string, branchId: string): Promise<void> {
    const status = await this.getBranchDeleteStatus(tenantId, branchId);
    if (!status.canDelete) {
      throw new Error(status.message || 'Branch cannot be deleted.');
    }
    await this.db.transaction(async (client) => {
      // Warehouse may have id = branchId; delete inventory rows for this warehouse first (warehouse is deleted with branch or we delete warehouse)
      await client.query('DELETE FROM shop_inventory WHERE tenant_id = $1 AND warehouse_id = $2', [tenantId, branchId]);
      await client.query('DELETE FROM shop_inventory_movements WHERE tenant_id = $1 AND warehouse_id = $2', [tenantId, branchId]);
      await client.query('DELETE FROM shop_warehouses WHERE id = $1 AND tenant_id = $2', [branchId, tenantId]);
      await client.query('DELETE FROM shop_branches WHERE id = $1 AND tenant_id = $2', [branchId, tenantId]);
    });
  }

  // --- Warehouse Methods ---
  async getWarehouses(tenantId: string) {
    const warehouses = await this.db.query('SELECT * FROM shop_warehouses WHERE tenant_id = $1 ORDER BY name ASC', [tenantId]);
    const branches = await this.db.query('SELECT * FROM shop_branches WHERE tenant_id = $1', [tenantId]);

    if (!hostedEdition() && warehouses.length < branches.length) {
      for (const branch of branches) {
        const hasWh = warehouses.some((w: any) => w.id === branch.id);
        if (!hasWh) {
          await this.db.query(`
            INSERT INTO shop_warehouses (id, tenant_id, name, code, location)
            VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING
          `, [branch.id, tenantId, branch.name, branch.code, branch.location || 'Store']);
        }
      }
      return this.db.query('SELECT * FROM shop_warehouses WHERE tenant_id = $1 ORDER BY name ASC', [tenantId]);
    }

    if (warehouses.length === 0) {
      const defaultWarehouse = await this.db.query(`
        INSERT INTO shop_warehouses (tenant_id, name, code, location, is_active)
        VALUES ($1, 'Main Warehouse', 'WH-MAIN', 'Head Office', TRUE) RETURNING *
      `, [tenantId]);
      return defaultWarehouse;
    }

    return warehouses;
  }

  async createWarehouse(tenantId: string, data: any) {
    const res = await this.db.query(`
      INSERT INTO shop_warehouses (tenant_id, name, code, location, is_active)
      VALUES ($1, $2, $3, $4, $5) RETURNING id
    `, [tenantId, data.name, data.code || `WH-${Date.now().toString().slice(-4)}`, data.location || '', data.isActive ?? true]);
    return res[0].id;
  }

  // --- Terminal Methods ---
  async getTerminals(tenantId: string) {
    // Provisioning belongs to control. Do not create devices on a cloud read or expose local pairing fields.
    if (hostedEdition()) return this.db.query(`SELECT id, tenant_id, branch_id, name, code, status, version,
      last_sync, health_score, requires_shift, created_at, updated_at FROM shop_terminals
      WHERE tenant_id = $1 AND NOT restored_historical ORDER BY name`, [tenantId]);
    const res = await this.db.query('SELECT * FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY name ASC', [tenantId]);
    if (res.length === 0) {
      const branches = await this.getBranches(tenantId);
      if (branches.length > 0) {
        await this.createTerminal(tenantId, { branchId: branches[0].id, name: 'Terminal 1', code: 'T-01', status: 'Online' });
        return this.db.query('SELECT * FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY name ASC', [tenantId]);
      }
    }
    return res;
  }

  async createTerminal(tenantId: string, data: any) {
    const res = await this.db.query(`
      INSERT INTO shop_terminals (tenant_id, branch_id, name, code, status, version, ip_address)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
    `, [tenantId, data.branchId, data.name, data.code || `T-${Date.now().toString().slice(-4)}`,
      data.status || 'Offline', data.version || '1.0.0', data.ipAddress || '0.0.0.0']);
    return res[0].id;
  }

  async updateTerminal(tenantId: string, terminalId: string, data: any) {
    return this.db.query(`
      UPDATE shop_terminals
      SET name = COALESCE($1, name), status = COALESCE($2, status), last_sync = COALESCE($3, last_sync),
          ip_address = COALESCE($4, ip_address), health_score = COALESCE($5, health_score), updated_at = NOW()
      WHERE id = $6 AND tenant_id = $7
    `, [data.name, data.status, data.last_sync, data.ip_address, data.health_score, terminalId, tenantId]);
  }

  async deleteTerminal(tenantId: string, terminalId: string) {
    return this.db.query('DELETE FROM shop_terminals WHERE id = $1 AND tenant_id = $2', [terminalId, tenantId]);
  }

  // --- Product Methods ---
  async getProducts(tenantId: string) {
    return this.db.query(
      'SELECT * FROM shop_products WHERE tenant_id = $1 AND is_active = TRUE AND COALESCE(sales_deactivated, FALSE) = FALSE ORDER BY popularity_score DESC, name ASC',
      [tenantId]
    );
  }

  /** Single product by id (tenant-scoped). Used for post-save verification. */
  async getProductById(tenantId: string, productId: string) {
    const rows = await this.db.query(
      'SELECT * FROM shop_products WHERE id = $1 AND tenant_id = $2',
      [productId, tenantId]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  async getPopularProducts(tenantId: string, limit = 10) {
    return this.db.query(`
      SELECT p.*, SUM(si.quantity) as total_sold
      FROM shop_products p
      JOIN shop_sale_items si ON p.id = si.product_id AND si.tenant_id = $1
      WHERE p.tenant_id = $1 AND p.is_active = TRUE AND COALESCE(p.sales_deactivated, FALSE) = FALSE
      GROUP BY p.id
      ORDER BY total_sold DESC
      LIMIT $2
    `, [tenantId, limit]);
  }

  async recalculatePopularityScores(tenantId: string) {
    return this.db.execute(`
      WITH product_sales AS (
        SELECT product_id, SUM(quantity) as total_sold
        FROM shop_sale_items
        WHERE tenant_id = $1
        GROUP BY product_id
      )
      UPDATE shop_products
      SET popularity_score = COALESCE(ps.total_sold, 0),
          updated_at = NOW()
      FROM product_sales ps
      WHERE id = ps.product_id AND tenant_id = $1
    `, [tenantId]);
  }

  /** `opts.client`: create inside the CALLER's transaction (the migration package posts everything or nothing); the caller then refreshes the caches. */
  async createProduct(tenantId: string, data: any, opts: { client?: any } = {}) {
    const name = String(data?.name ?? '').trim();
    if (!name) {
      await insertSystemLog({
        tenantId,
        module: 'PRODUCT_CREATE',
        payload: data,
        error: 'Validation failed: product name is required',
      });
      throw new Error('Product name is required.');
    }

    const runIn = <T,>(cb: (c: any) => Promise<T>): Promise<T> => (opts.client ? cb(opts.client) : this.db.transaction(cb));
    const createdRow = await runIn(async (client) => {
      let categoryId: string | null = data.category_id || null;
      let subcategoryId: string | null = data.subcategory_id ?? data.subcategoryId ?? null;
      categoryId = await resolveCategoryRef(client, tenantId, categoryId);
      subcategoryId = await resolveCategoryRef(client, tenantId, subcategoryId);
      if (subcategoryId) {
        const srows = await client.query(
          'SELECT parent_id FROM categories WHERE tenant_id = $1 AND id = $2',
          [tenantId, subcategoryId]
        );
        if (srows.length && srows[0].parent_id) {
          categoryId = srows[0].parent_id;
        }
      } else if (categoryId) {
        const crows = await client.query(
          'SELECT parent_id FROM categories WHERE tenant_id = $1 AND id = $2',
          [tenantId, categoryId]
        );
        if (crows.length && crows[0].parent_id) {
          subcategoryId = categoryId;
          categoryId = crows[0].parent_id;
        }
      }

      try {
        const sku = (data.sku && String(data.sku).trim()) || `SKU-${Date.now()}`;

        const mobileDesc = data.mobile_description ?? data.description ?? null;
        const createdBy = data.created_by || data.createdBy || null;
        const weight = parseProductWeight(data.weight);
        const weightUnit = trimTextField(data.weight_unit ?? data.weightUnit);
        const size = trimTextField(data.size);
        const color = trimTextField(data.color);
        const material = trimTextField(data.material);
        const originCountry = trimTextField(data.origin_country ?? data.originCountry);
        const attributesObj = normalizeProductAttributesInput(data.attributes);

        let brand = trimTextField(data.brand);
        let brandIdResolved: string | null = null;
        const extBid = data.brand_id ?? data.brandId;
        if (extBid != null && String(extBid).trim() !== '') {
          const bRows = await client.query(
            `SELECT id, name FROM shop_brands WHERE id = $1 AND tenant_id = $2`,
            [String(extBid).trim(), tenantId]
          );
          if (bRows.length === 0) {
            throw new Error('Invalid brand. Choose a brand from the list or clear the brand field.');
          }
          brandIdResolved = bRows[0].id;
          if (!brand) brand = bRows[0].name;
        } else {
          brandIdResolved = await resolveOrCreateShopBrandId(client, tenantId, brand);
        }

        const res = await client.query(`
          INSERT INTO shop_products (
            tenant_id, name, sku, barcode, category_id, subcategory_id, unit,
            cost_price, retail_price, tax_rate, reorder_point, image_url, is_active, mobile_description, created_by,
            brand, brand_id, weight, weight_unit, size, color, material, origin_country, attributes
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21, $22, $23, $24::jsonb) RETURNING *
        `, [
          tenantId, name, sku, data.barcode || null,
          categoryId, subcategoryId, data.unit || 'pcs', data.cost_price || 0, data.retail_price || 0,
          data.tax_rate || 0, data.reorder_point || 10, normalizeImageUrl(data.image_url), true, mobileDesc,
          createdBy,
          brand, brandIdResolved, weight, weightUnit, size, color, material, originCountry, JSON.stringify(attributesObj),
        ]);
        if (!res.length) {
          throw new Error('Database write failed — no product row returned after insert.');
        }
        const row = res[0];
        const pid = row.id;

        let whRes = await client.query('SELECT id FROM shop_warehouses WHERE tenant_id = $1 LIMIT 1', [tenantId]);
        let warehouseId;

        if (whRes.length === 0) {
          const newWh = await client.query(`
            INSERT INTO shop_warehouses (tenant_id, name, code, location, is_active)
            VALUES ($1, 'Main Warehouse', 'MAIN', 'Default Location', TRUE) RETURNING id
          `, [tenantId]);
          warehouseId = newWh[0].id;
        } else {
          warehouseId = whRes[0].id;
        }

        await client.query(`
          INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand)
          VALUES ($1, $2, $3, 0)
          ON CONFLICT (tenant_id, product_id, warehouse_id) DO NOTHING
        `, [tenantId, pid, warehouseId]);

        return row;
      } catch (err: any) {
        console.error('❌ [ShopService] createProduct failed:', err);
        await insertSystemLog({
          tenantId,
          module: 'PRODUCT_CREATE',
          payload: { name: data?.name, sku: data?.sku },
          error: err.message || String(err),
        });
        if (err.code === '23505') throw new Error(`SKU already exists.`);
        throw new Error(err.message || 'Unknown database error');
      }
    });
    if (opts.client) return createdRow;
    // The POS catalog list is cached per tenant: a new SKU must show in POS on the next load, not 25 s later.
    invalidateInventorySkuListCache(tenantId);
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return createdRow;
  }

  async updateProduct(tenantId: string, productId: string, data: any) {
    const row = await this.db.transaction(async (client) => {
      try {
        const prevRows = await client.query(
          `SELECT name, sku, barcode, category_id, subcategory_id, unit, cost_price, retail_price, tax_rate,
                  reorder_point, image_url, is_active, mobile_description, sales_deactivated,
                  brand, brand_id, weight, weight_unit, size, color, material, origin_country, attributes
           FROM shop_products WHERE id = $1 AND tenant_id = $2`,
          [productId, tenantId]
        );
        if (!prevRows.length) {
          throw new Error('Product not found or could not be updated (no matching row).');
        }
        const prev = prevRows[0];

        let categoryId =
          data.category_id !== undefined || data.categoryId !== undefined
            ? data.category_id ?? data.categoryId
            : prev.category_id;
        let subcategoryId =
          data.subcategory_id !== undefined || data.subcategoryId !== undefined
            ? data.subcategory_id ?? data.subcategoryId
            : prev.subcategory_id;

        categoryId = await resolveCategoryRef(client, tenantId, categoryId);
        subcategoryId = await resolveCategoryRef(client, tenantId, subcategoryId);
        if (subcategoryId) {
          const srows = await client.query(
            'SELECT parent_id FROM categories WHERE tenant_id = $1 AND id = $2',
            [tenantId, subcategoryId]
          );
          if (srows.length && srows[0].parent_id) {
            categoryId = srows[0].parent_id;
          }
        } else if (categoryId) {
          const crows = await client.query(
            'SELECT parent_id FROM categories WHERE tenant_id = $1 AND id = $2',
            [tenantId, categoryId]
          );
          if (crows.length && crows[0].parent_id) {
            subcategoryId = categoryId;
            categoryId = crows[0].parent_id;
          }
        }

        const name = data.name !== undefined ? data.name : prev.name;
        const sku = data.sku !== undefined ? data.sku : prev.sku;
        const barcode = data.barcode !== undefined ? data.barcode : prev.barcode;
        const unit = data.unit !== undefined ? data.unit : prev.unit;
        const costPrice = data.cost_price !== undefined || data.cost !== undefined ? data.cost_price ?? data.cost : prev.cost_price;
        const retailPrice = data.retail_price !== undefined || data.price !== undefined ? data.retail_price ?? data.price : prev.retail_price;
        const taxRate = data.tax_rate !== undefined || data.taxRate !== undefined ? data.tax_rate ?? data.taxRate : prev.tax_rate;
        const reorderPoint =
          data.reorder_point !== undefined || data.reorderPoint !== undefined
            ? data.reorder_point ?? data.reorderPoint
            : prev.reorder_point;
        const imageUrl =
          data.image_url !== undefined ? normalizeImageUrl(data.image_url) : normalizeImageUrl(prev.image_url);
        const isActive = data.is_active !== undefined ? data.is_active : prev.is_active;
        const mobileDesc =
          data.mobile_description !== undefined
            ? data.mobile_description
            : data.description !== undefined
              ? data.description
              : undefined;
        const salesDeactivatedParam =
          data.sales_deactivated !== undefined ? Boolean(data.sales_deactivated) : null;

        let nextWeight = prev.weight;
        if (data.weight !== undefined) {
          if (data.weight === null || data.weight === '') nextWeight = null;
          else nextWeight = parseProductWeight(data.weight) as any;
        }
        const nextWeightUnit =
          data.weight_unit !== undefined || data.weightUnit !== undefined
            ? trimTextField(data.weight_unit ?? data.weightUnit)
            : prev.weight_unit;
        const nextSize = data.size !== undefined ? trimTextField(data.size) : prev.size;
        const nextColor = data.color !== undefined ? trimTextField(data.color) : prev.color;
        const nextMaterial =
          data.material !== undefined ? trimTextField(data.material) : prev.material;
        const nextOrigin =
          data.origin_country !== undefined || data.originCountry !== undefined
            ? trimTextField(data.origin_country ?? data.originCountry)
            : prev.origin_country;

        let nextBrand = data.brand !== undefined ? trimTextField(data.brand) : prev.brand;
        let nextBrandId: string | null;
        if (data.brand_id !== undefined || data.brandId !== undefined) {
          const raw = data.brand_id !== undefined ? data.brand_id : data.brandId;
          if (raw === null || raw === '') {
            nextBrandId = null;
            if (data.brand === undefined) nextBrand = null;
          } else {
            const bRows = await client.query(
              `SELECT id, name FROM shop_brands WHERE id = $1 AND tenant_id = $2`,
              [String(raw).trim(), tenantId]
            );
            if (bRows.length === 0) throw new Error('Invalid brand for this store.');
            nextBrandId = bRows[0].id;
            if (data.brand === undefined) nextBrand = bRows[0].name;
          }
        } else if (data.brand !== undefined) {
          nextBrandId = await resolveOrCreateShopBrandId(client, tenantId, nextBrand);
        } else {
          nextBrandId = prev.brand_id ?? null;
        }

        let nextAttributesJson: string;
        if (data.attributes !== undefined) {
          nextAttributesJson = JSON.stringify(normalizeProductAttributesInput(data.attributes));
        } else {
          const a = prev.attributes;
          nextAttributesJson =
            typeof a === 'string' ? a : JSON.stringify(a && typeof a === 'object' ? a : {});
        }

        const res = await client.query(`
          UPDATE shop_products
          SET name = $1, sku = $2, barcode = $3, category_id = $4, subcategory_id = $5, unit = $6,
              cost_price = $7, retail_price = $8, tax_rate = $9, reorder_point = $10,
              image_url = $11, is_active = $12, updated_at = NOW(),
              mobile_description = COALESCE($15, mobile_description),
              sales_deactivated = COALESCE($16::boolean, sales_deactivated),
              brand = $17, brand_id = $18, weight = $19, weight_unit = $20, size = $21, color = $22, material = $23,
              origin_country = $24, attributes = $25::jsonb
          WHERE id = $13 AND tenant_id = $14
          RETURNING *
        `, [
          name,
          sku,
          barcode,
          categoryId,
          subcategoryId,
          unit,
          costPrice,
          retailPrice,
          taxRate,
          reorderPoint,
          imageUrl,
          isActive,
          productId,
          tenantId,
          mobileDesc === undefined ? null : mobileDesc,
          salesDeactivatedParam,
          nextBrand,
          nextBrandId,
          nextWeight,
          nextWeightUnit,
          nextSize,
          nextColor,
          nextMaterial,
          nextOrigin,
          nextAttributesJson,
        ]);
        if (!res.length) {
          throw new Error('Product not found or could not be updated (no matching row).');
        }
        return res[0];
      } catch (err: any) {
        await insertSystemLog({
          tenantId,
          module: 'PRODUCT_UPDATE',
          payload: { productId, sku: data?.sku },
          error: err.message || String(err),
        });
        if (err.code === '23505') throw new Error('SKU already exists.');
        throw new Error(`Failed to update product: ${err.message}`);
      }
    });
    invalidateInventorySkuListCache(tenantId);
    return row;
  }

  /** Check if a product (SKU) can be deleted: no inventory on hand, and not used in any sales, mobile orders, or purchase bills. */
  async getProductDeleteStatus(tenantId: string, productId: string): Promise<{ canDelete: boolean; message?: string }> {
    const [invRows, saleRows, mobileRows, billRows] = await Promise.all([
      this.db.query<{ total: string }>(
        'SELECT COALESCE(SUM(quantity_on_hand), 0)::text AS total FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2',
        [tenantId, productId]
      ),
      this.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM shop_sale_items WHERE tenant_id = $1 AND product_id = $2',
        [tenantId, productId]
      ),
      this.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM mobile_order_items WHERE tenant_id = $1 AND product_id = $2',
        [tenantId, productId]
      ),
      this.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM purchase_bill_items WHERE tenant_id = $1 AND product_id = $2',
        [tenantId, productId]
      )
    ]);
    const totalOnHand = parseFloat(invRows[0]?.total ?? '0');
    const saleCount = parseInt(saleRows[0]?.count ?? '0', 10);
    const mobileCount = parseInt(mobileRows[0]?.count ?? '0', 10);
    const billCount = parseInt(billRows[0]?.count ?? '0', 10);
    if (totalOnHand > 0) {
      return { canDelete: false, message: 'This SKU cannot be deleted because it has inventory on hand. Please adjust or transfer stock to zero first.' };
    }
    if (saleCount > 0) {
      return { canDelete: false, message: 'This SKU cannot be deleted because it is used in sales transactions. Please delete or void those transactions first.' };
    }
    if (mobileCount > 0) {
      return { canDelete: false, message: 'This SKU cannot be deleted because it is used in mobile orders.' };
    }
    if (billCount > 0) {
      return { canDelete: false, message: 'This SKU cannot be deleted because it is used in procurement (purchase) bills. Please delete or amend those bills first.' };
    }
    return { canDelete: true };
  }

  /** Delete a product (SKU). Fails if has inventory or is used in any transaction (sales, mobile orders, purchase bills). */
  async deleteProduct(tenantId: string, productId: string): Promise<void> {
    const status = await this.getProductDeleteStatus(tenantId, productId);
    if (!status.canDelete) {
      throw new Error(status.message ?? 'This SKU cannot be deleted because it is used in transactions.');
    }
    await this.db.transaction(async (client) => {
      await client.query('DELETE FROM shop_inventory_movements WHERE tenant_id = $1 AND product_id = $2', [tenantId, productId]);
      const res = await client.query('DELETE FROM shop_products WHERE id = $1 AND tenant_id = $2 RETURNING id', [productId, tenantId]);
      if (res.length === 0) {
        throw new Error('Product not found or already deleted.');
      }
    });
    invalidateInventorySkuListCache(tenantId);
  }

  // --- Inventory Methods ---
  async getInventory(tenantId: string) {
    const t0 = Date.now();
    const rows = await this.db.query(
      `
      WITH batch_sellable AS (
        SELECT tenant_id, product_id, warehouse_id,
          COALESCE(SUM(quantity_remaining) FILTER (
            WHERE quantity_remaining > 0
              AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)
          ), 0)::numeric AS batch_sellable_sum
        FROM inventory_batches
        WHERE tenant_id = $1
        GROUP BY tenant_id, product_id, warehouse_id
      ),
      batch_wh AS (
        SELECT DISTINCT tenant_id, product_id, warehouse_id
        FROM inventory_batches
        WHERE tenant_id = $1
      )
      SELECT i.*, p.name AS product_name, p.sku, p.retail_price, w.name AS warehouse_name,
        GREATEST(0,
          CASE
            WHEN bw.product_id IS NOT NULL
            THEN GREATEST(0, COALESCE(bs.batch_sellable_sum, 0) - COALESCE(i.quantity_reserved, 0))
            ELSE GREATEST(COALESCE(i.quantity_on_hand, 0) - COALESCE(i.quantity_reserved, 0), 0)
          END
        )::numeric AS sellable_on_hand
      FROM shop_inventory i
      JOIN shop_products p ON i.product_id = p.id AND p.tenant_id = $1
      JOIN shop_warehouses w ON i.warehouse_id = w.id AND w.tenant_id = $1
      LEFT JOIN batch_sellable bs
        ON bs.tenant_id = i.tenant_id AND bs.product_id = i.product_id AND bs.warehouse_id = i.warehouse_id
      LEFT JOIN batch_wh bw
        ON bw.tenant_id = i.tenant_id AND bw.product_id = i.product_id AND bw.warehouse_id = i.warehouse_id
      WHERE i.tenant_id = $1
    `,
      [tenantId]
    );
    const ms = Date.now() - t0;
    if (ms > 150) console.log(`[perf] getInventory tenant=${tenantId} rows=${rows.length} ${ms}ms`);
    return rows;
  }

  /**
   * Paginated per-SKU inventory with server-side search/filters and warehouse_stock JSON.
   * Avoids N+1 and correlated subqueries; use for inventory UI instead of getProducts + getInventory.
   */
  async listInventorySkus(
    tenantId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      /** all | low | out | in | near_expiry */
      stockFilter?: string;
      /** Whitelisted column/expression key for ORDER BY (see INVENTORY_SKU_SORT_SQL). */
      sortBy?: string;
      sortDir?: 'asc' | 'desc';
      skipCache?: boolean;
      /** When set, only rows whose product or related inventory row changed after this ISO timestamp (for incremental sync). */
      updatedSince?: string;
      /** POS catalog load: skip expensive per-product expiry aggregation. */
      forPos?: boolean;
    } = {}
  ) {
    const t0 = Date.now();
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(10000, Math.max(1, options.limit ?? 50));
    const offset = (page - 1) * limit;
    const searchRaw = (options.search ?? '').trim();
    const stockFilter = (options.stockFilter ?? 'all').toLowerCase();
    const skipCache = options.skipCache === true;
    const forPos = options.forPos === true;
    const updatedSince =
      options.updatedSince && !Number.isNaN(Date.parse(options.updatedSince))
        ? options.updatedSince
        : '';

    /** Keys → SQL fragments on counted row (filtered product aggregate). Only whitelist entries here. */
    const INVENTORY_SKU_SORT_SQL: Record<string, string> = {
      name: 'name',
      sku: 'sku',
      barcode: "COALESCE(barcode, '')",
      category_id: 'category_id',
      subcategory_id: 'subcategory_id',
      unit: 'unit',
      brand: "COALESCE(brand, '')",
      cost_price: 'cost_price',
      retail_price: 'retail_price',
      margin_pct: `(CASE WHEN COALESCE(retail_price::numeric, 0) > 0 THEN (COALESCE(retail_price::numeric, 0) - COALESCE(cost_price::numeric, 0)) / NULLIF(retail_price::numeric, 0) ELSE NULL END)`,
      margin_amount: '(COALESCE(retail_price::numeric, 0) - COALESCE(cost_price::numeric, 0))',
      on_hand: 'on_hand',
      available: 'available',
      reserved_total: 'reserved_total',
      reorder_point: 'reorder_point',
      nearest_expiry: 'nearest_expiry',
      sales_deactivated: 'sales_deactivated',
      weight: 'COALESCE(weight::numeric, 0)',
    };

    const rawSortKey = String(options.sortBy ?? 'name')
      .trim()
      .toLowerCase();
    const sortKey = INVENTORY_SKU_SORT_SQL[rawSortKey] ? rawSortKey : 'name';
    const orderExpr = INVENTORY_SKU_SORT_SQL[sortKey];
    const sortDirSql = options.sortDir === 'desc' ? 'DESC' : 'ASC';

    const listVersion = inventoryListVersion(tenantId); // read BEFORE the query: a change during it must not be cached as current
    const cacheKey = `${tenantId}:${page}:${limit}:${searchRaw}:${stockFilter}:${updatedSince || '—'}:${sortKey}:${sortDirSql}:${forPos ? 'pos' : 'full'}`;
    if (!skipCache && !updatedSince) {
      const hit = getInventorySkuList<object>(cacheKey);
      if (hit) {
        return { ...hit, _cache: 'hit' as const, serverMs: Date.now() - t0 };
      }
    }

    const params: unknown[] = [tenantId];
    let p = 2;
    let searchClause = '';
    if (searchRaw.length > 0) {
      const safe = `%${searchRaw.replace(/[%_\\]/g, (ch) => '\\' + ch)}%`;
      params.push(safe);
      searchClause = `AND (p.name ILIKE $${p} ESCAPE '\\' OR p.sku ILIKE $${p} ESCAPE '\\' OR COALESCE(p.barcode, '') ILIKE $${p} ESCAPE '\\')`;
      p++;
    }

    let stockClause = '';
    if (stockFilter === 'low') {
      stockClause = 'AND on_hand <= COALESCE(reorder_point, 0)';
    } else if (stockFilter === 'out') {
      stockClause = 'AND on_hand <= 0';
    } else if (stockFilter === 'in') {
      stockClause = 'AND on_hand > 0';
    } else if (stockFilter === 'near_expiry') {
      stockClause = `AND nearest_expiry IS NOT NULL
        AND nearest_expiry >= CURRENT_DATE
        AND nearest_expiry <= CURRENT_DATE + INTERVAL '30 days'`;
    }

    let updatedSinceClause = '';
    if (updatedSince) {
      params.push(updatedSince);
      updatedSinceClause = `AND (
          p.updated_at > $${p}
          OR EXISTS (
            SELECT 1 FROM shop_inventory si
            WHERE si.tenant_id = p.tenant_id AND si.product_id = p.id AND si.updated_at > $${p}
          )
        )`;
      p++;
    }

    const includeExpiryAgg = !hostedEdition() || !forPos || stockFilter === 'near_expiry';
    const nearestExpiryCte = includeExpiryAgg
      ? `,
      expiry_lots AS (
        -- The stock balance already subtracts holds once. Project the same
        -- warehouse hold onto FEFO order only to find the first usable date.
        SELECT b.product_id,b.warehouse_id,b.expiry_date,
          COALESCE(i.quantity_reserved,0) AS held,
          SUM(b.quantity_remaining) OVER (
            PARTITION BY b.tenant_id,b.product_id,b.warehouse_id
            ORDER BY b.expiry_date ASC NULLS LAST,b.created_at,b.id
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS through_lot
        FROM inventory_batches b
        JOIN i_enriched i ON i.tenant_id=b.tenant_id AND i.product_id=b.product_id AND i.warehouse_id=b.warehouse_id
        WHERE b.tenant_id=$1 AND b.quantity_remaining>0 AND i.sellable_on_hand>0
          AND (b.expiry_date IS NULL OR b.expiry_date>=CURRENT_DATE)
      ), expiry_by_site AS (
        SELECT product_id,warehouse_id,MIN(expiry_date) AS nearest
        FROM expiry_lots WHERE through_lot>held
        GROUP BY product_id,warehouse_id
      ), nearest_expiry AS (
        SELECT product_id,MIN(nearest) AS nearest_expiry,
          jsonb_object_agg(warehouse_id::text,nearest::text) AS warehouse_expiry
        FROM expiry_by_site GROUP BY product_id
      )`
      : '';
    const filteredFrom = includeExpiryAgg
      ? `SELECT pa.*, ne.nearest_expiry::text AS nearest_expiry, ne.warehouse_expiry
        FROM pa
        LEFT JOIN nearest_expiry ne ON ne.product_id = pa.id
        WHERE TRUE
          ${stockClause}`
      : `SELECT pa.*, NULL::date AS nearest_expiry
        FROM pa
        WHERE TRUE
          ${stockClause}`;

    const sql = `
      WITH batch_sellable AS (
        SELECT tenant_id, product_id, warehouse_id,
          COALESCE(SUM(quantity_remaining) FILTER (
            WHERE quantity_remaining > 0
              AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE)
          ), 0)::numeric AS batch_sellable_sum
        FROM inventory_batches
        WHERE tenant_id = $1
        GROUP BY tenant_id, product_id, warehouse_id
      ),
      batch_wh AS (
        SELECT DISTINCT tenant_id, product_id, warehouse_id
        FROM inventory_batches
        WHERE tenant_id = $1
      ),
      i_enriched AS (
        SELECT
          i.tenant_id,
          i.product_id,
          i.warehouse_id,
          i.quantity_on_hand,
          i.quantity_reserved,
          GREATEST(0,
            CASE
              WHEN bw.product_id IS NOT NULL
              THEN GREATEST(0, COALESCE(bs.batch_sellable_sum, 0) - COALESCE(i.quantity_reserved, 0))
              ELSE GREATEST(COALESCE(i.quantity_on_hand, 0) - COALESCE(i.quantity_reserved, 0), 0)
            END
          )::numeric AS sellable_on_hand
        FROM shop_inventory i
        LEFT JOIN batch_sellable bs
          ON bs.tenant_id = i.tenant_id AND bs.product_id = i.product_id AND bs.warehouse_id = i.warehouse_id
        LEFT JOIN batch_wh bw
          ON bw.tenant_id = i.tenant_id AND bw.product_id = i.product_id AND bw.warehouse_id = i.warehouse_id
        WHERE i.tenant_id = $1
      )${nearestExpiryCte},
      inv_agg AS (
        SELECT
          ie.product_id,
          COALESCE(SUM(ie.quantity_on_hand), 0)::numeric AS on_hand,
          COALESCE(SUM(ie.sellable_on_hand), 0)::numeric AS available,
          COALESCE(SUM(ie.quantity_reserved), 0)::numeric AS reserved_total,
          COALESCE(
            jsonb_object_agg(ie.warehouse_id::text, ie.quantity_on_hand)
              FILTER (WHERE ie.warehouse_id IS NOT NULL),
            '{}'::jsonb
          ) AS warehouse_stock,
          COALESCE(
            jsonb_object_agg(ie.warehouse_id::text, ie.sellable_on_hand)
              FILTER (WHERE ie.warehouse_id IS NOT NULL),
            '{}'::jsonb
          ) AS warehouse_sellable,
          COALESCE(
            jsonb_object_agg(ie.warehouse_id::text, ie.quantity_reserved)
              FILTER (WHERE ie.warehouse_id IS NOT NULL),
            '{}'::jsonb
          ) AS warehouse_reserved
        FROM i_enriched ie
        GROUP BY ie.product_id
      ),
      pa AS (
        SELECT
          p.id,
          p.sku,
          p.barcode,
          p.name,
          p.category_id,
          p.subcategory_id,
          p.unit,
          p.cost_price,
          p.retail_price,
          p.reorder_point,
          p.image_url,
          p.mobile_description,
          COALESCE(p.sales_deactivated, FALSE) AS sales_deactivated,
          p.brand,
          p.brand_id,
          p.weight,
          p.weight_unit,
          p.size,
          p.color,
          p.material,
          p.origin_country,
          p.attributes,
          COALESCE(ia.on_hand, 0)::numeric AS on_hand,
          COALESCE(ia.available, 0)::numeric AS available,
          COALESCE(ia.reserved_total, 0)::numeric AS reserved_total,
          COALESCE(ia.warehouse_stock, '{}'::jsonb) AS warehouse_stock,
          COALESCE(ia.warehouse_sellable, '{}'::jsonb) AS warehouse_sellable,
          COALESCE(ia.warehouse_reserved, '{}'::jsonb) AS warehouse_reserved
        FROM shop_products p
        LEFT JOIN inv_agg ia ON ia.product_id = p.id
        WHERE p.tenant_id = $1 AND p.is_active = TRUE
          ${updatedSinceClause}
          ${searchClause}
      ),
      filtered AS (
        ${filteredFrom}
      ),
      counted AS (
        SELECT f.*, COUNT(*) OVER ()::int AS __total
        FROM filtered f
      )
      SELECT * FROM counted
      ORDER BY ${orderExpr} ${sortDirSql} NULLS LAST, sku ASC NULLS LAST
      LIMIT $${p} OFFSET $${p + 1}
    `;
    params.push(limit, offset);

    const rows = await this.db.query(sql, params);
    const serverMs = Date.now() - t0;
    if (serverMs > 200) console.log(`[perf] listInventorySkus tenant=${tenantId} rows=${rows.length} ${serverMs}ms`);

    const total = rows.length > 0 ? Number(rows[0].__total ?? 0) : 0;
    const items = rows.map((r: Record<string, unknown>) => {
      const { __total, ...rest } = r;
      return rest;
    });

    const payload = {
      items,
      total,
      page,
      limit,
      serverMs,
    };

    if (!skipCache && !updatedSince) storeInventorySkuList(cacheKey, payload, listVersion);

    return payload;
  }

  async getAdjustmentLots(tenantId:string,productId:string,warehouseId:string){
    return this.db.query(`SELECT id,batch_no,expiry_date::text expiry,quantity_remaining,
      (expiry_date IS NULL OR expiry_date>=CURRENT_DATE) eligible
      FROM inventory_batches WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3 AND quantity_remaining>0
      ORDER BY expiry_date ASC NULLS LAST,created_at ASC`,[tenantId,productId,warehouseId]);
  }

  async getInventoryExpirySummary(tenantId: string) {
    const kpi = await this.db.query(
      `SELECT
         COALESCE(SUM(quantity_remaining) FILTER (
           WHERE expiry_date IS NOT NULL AND expiry_date < CURRENT_DATE AND quantity_remaining > 0
         ), 0)::numeric AS expired_qty,
         COALESCE(SUM(quantity_remaining) FILTER (
           WHERE expiry_date IS NOT NULL
             AND expiry_date >= CURRENT_DATE
             AND expiry_date <= CURRENT_DATE + INTERVAL '7 days'
             AND quantity_remaining > 0
         ), 0)::numeric AS expiring_7_qty,
         COALESCE(SUM(quantity_remaining) FILTER (
           WHERE expiry_date IS NOT NULL
             AND expiry_date >= CURRENT_DATE
             AND expiry_date <= CURRENT_DATE + INTERVAL '30 days'
             AND quantity_remaining > 0
         ), 0)::numeric AS expiring_30_qty
       FROM inventory_batches
       WHERE tenant_id = $1`,
      [tenantId]
    );
    const rows = await this.db.query(
      `SELECT b.id, b.product_id, b.warehouse_id, b.batch_no, b.expiry_date,
              b.quantity_remaining, b.cost_price, p.name AS product_name, p.sku,
              w.name AS warehouse_name
       FROM inventory_batches b
       JOIN shop_products p ON b.product_id = p.id AND p.tenant_id = $1
       JOIN shop_warehouses w ON b.warehouse_id = w.id AND w.tenant_id = $1
       WHERE b.tenant_id = $1 AND b.quantity_remaining > 0 AND b.expiry_date IS NOT NULL
       ORDER BY b.expiry_date ASC NULLS LAST
       LIMIT 400`,
      [tenantId]
    );
    return { kpi: kpi[0] || {}, rows };
  }

  /** Correct a wrongly entered batch expiry date (inventory_batches row). */
  async updateInventoryBatchExpiry(tenantId: string, batchId: string, expiryDate: unknown) {
    const raw = String(expiryDate ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new Error('Invalid expiry date; use YYYY-MM-DD');
    }
    const probe = new Date(`${raw}T12:00:00`);
    if (Number.isNaN(probe.getTime())) {
      throw new Error('Invalid expiry date');
    }
    const rows = await this.db.query<{ id: string; expiry_date: string }>(
      `UPDATE inventory_batches
       SET expiry_date = $3
       WHERE tenant_id = $1 AND id = $2
       RETURNING id, expiry_date`,
      [tenantId, batchId, raw]
    );
    if (!rows.length) {
      throw new Error('Batch not found');
    }
    invalidateInventorySkuListCache(tenantId);
    return rows[0];
  }

  async getInventoryMovements(tenantId: string, productId?: string, maxRows = 5000) {
    // Anchor the standalone register to the balance in this same PostgreSQL snapshot.
    // The SKU catalog has its own lifetime and may not have observed a pickup yet.
    const standalone = !hostedEdition();
    let query = `
      SELECT m.*, p.name as product_name, p.sku, w.name as warehouse_name
             ${standalone ? `, i.quantity_on_hand AS warehouse_on_hand,
          CASE WHEN m.type IN ('Hybrid pickup','Hybrid return') THEN 'H-'||upper(left(m.reference_id,8))
               WHEN m.type='Sale' THEN sale.sale_number WHEN m.type='Purchase' THEN bill.bill_number END AS business_ref` : ''}
      FROM shop_inventory_movements m
      ${standalone ? `LEFT JOIN shop_inventory i ON i.tenant_id=m.tenant_id
        AND i.product_id=m.product_id AND i.warehouse_id=m.warehouse_id
        LEFT JOIN shop_sales sale ON m.type='Sale' AND sale.tenant_id=m.tenant_id AND sale.id=m.reference_id
        LEFT JOIN purchase_bills bill ON m.type='Purchase' AND bill.tenant_id=m.tenant_id AND bill.id=m.reference_id` : ''}
      JOIN shop_products p ON m.product_id = p.id AND p.tenant_id = $1
      JOIN shop_warehouses w ON m.warehouse_id = w.id AND w.tenant_id = $1
      WHERE m.tenant_id = $1
    `;
    const params: unknown[] = [tenantId];
    if (productId) {
      query += ` AND m.product_id = $2`;
      params.push(productId);
    }
    query += ` ORDER BY m.created_at DESC${standalone ? ', m.id DESC' : ''}`;
    if (!productId) {
      const cap = Math.min(10000, Math.max(1, maxRows));
      params.push(cap);
      query += ` LIMIT $${params.length}`;
    }
    const t0 = Date.now();
    const rows = await this.db.query(query, params);
    const ms = Date.now() - t0;
    if (ms > 200) console.log(`[perf] getInventoryMovements tenant=${tenantId} rows=${rows.length} ${ms}ms`);
    return rows;
  }

  async adjustInventory(tenantId: string, data: {
    productId: string; warehouseId: string; quantity: number;
    type: string; referenceId?: string; reason?: string; userId: string;expectedOnHand?:number;firstLot?:string;
    /** uat.32: an opening load (Excel stock import, portable import): offset 31005. Never taken from the HTTP route. */
    openingLoad?: boolean;
    /** uat.33: a stock count line (countBatch): read as Reconciliation unless its reason names a loss. Never from HTTP. */
    countLine?: boolean;
  }) {
    const row=await this.db.transaction(client=>this.adjustLocked(client,tenantId,data));
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    invalidateInventorySkuListCache(tenantId);
    return row;
  }

  async reviewCounts(tenant:string,user:string,body:any){
    const { countBatch }=await import('./countBatch.js')
    const result=await countBatch(tenant,user,body,(tx,input)=>this.adjustLocked(tx,tenant,input))
    if(body.action==='confirm'){
      invalidateInventorySkuListCache(tenant)
      const {notifyDailyReportUpdated}=await import('./dailyReportNotify.js')
      notifyDailyReportUpdated(tenant).catch(()=>{})
    }
    return result
  }
  /**
   * uat.32: a warehouse transfer, both legs in one transaction (the Stock screen used to send only the source leg, so the
   * units left the source and never arrived). The source gives up its units FEFO; the destination receives batches with
   * the same cost and expiry, so the stock value is unchanged and nothing is posted (11301 is one account for all
   * warehouses). A retry with the same reference moves nothing twice. Refused, changing nothing: the same or an unknown
   * warehouse, a quantity that is not above zero, or more than the source can give.
   */
  async transferStock(tenantId: string, data: {
    productId: string; sourceWarehouseId: string; destinationWarehouseId: string; quantity: number;
    referenceId?: string; reason?: string; userId: string;
  }) {
    const qty = Number(data.quantity);
    const refuse = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
    if (!Number.isFinite(qty) || qty <= 0) throw refuse('Enter a transfer quantity above zero.');
    if (!data.sourceWarehouseId || !data.destinationWarehouseId) throw refuse('Choose both warehouses.');
    if (data.sourceWarehouseId === data.destinationWarehouseId) throw refuse('Choose a different destination warehouse.');
    const ref = String(data.referenceId || `trf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const result = await this.db.transaction(async (client: any) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenantId + ':transfer:' + ref]);
      const whs = await client.query('SELECT id FROM shop_warehouses WHERE tenant_id = $1 AND id = ANY($2::text[])',
        [tenantId, [data.sourceWarehouseId, data.destinationWarehouseId]]);
      if (whs.length !== 2) throw refuse('Warehouse not found.');
      const [product] = await client.query('SELECT id FROM shop_products WHERE tenant_id = $1 AND id = $2', [tenantId, data.productId]);
      if (!product) throw refuse('Item not found.');
      const prior = await client.query(`SELECT product_id, warehouse_id, quantity FROM shop_inventory_movements
        WHERE tenant_id = $1 AND type = 'Transfer' AND reference_id = $2`, [tenantId, ref]);
      if (prior.length) {
        const same = prior.length === 2 && prior.every((m: any) => m.product_id === data.productId) &&
          prior.some((m: any) => m.warehouse_id === data.sourceWarehouseId && Number(m.quantity) === -qty) &&
          prior.some((m: any) => m.warehouse_id === data.destinationWarehouseId && Number(m.quantity) === qty);
        if (!same) throw refuse('Transfer reference already used.');
        return { repeated: true };
      }
      // Lock both stock rows in a fixed order (the destination row is created if missing).
      await client.query(`INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, updated_at)
        VALUES ($1, $2, $3, 0, NOW()) ON CONFLICT (tenant_id, product_id, warehouse_id) DO NOTHING`,
        [tenantId, data.productId, data.destinationWarehouseId]);
      for (const w of [data.sourceWarehouseId, data.destinationWarehouseId].sort())
        await client.query('SELECT 1 FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 FOR UPDATE', [tenantId, data.productId, w]);
      let allocation;
      try {
        allocation = await deductInventoryFefo(client, tenantId, data.productId, data.sourceWarehouseId, qty, ref);
      } catch (e: any) {
        throw refuse(String(e?.message || 'Insufficient stock').replace(/^Insufficient stock/, 'Not enough stock in the source warehouse'));
      }
      const [src] = await client.query('SELECT quantity_on_hand, quantity_reserved FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3',
        [tenantId, data.productId, data.sourceWarehouseId]);
      if (Number(src.quantity_on_hand) < Number(src.quantity_reserved ?? 0)) throw refuse('Not enough unreserved stock in the source warehouse.');
      const productCost = Number(await fetchUnitCostForProduct(client, tenantId, data.productId)) || 0;
      const destBatched = (await client.query('SELECT 1 FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 LIMIT 1',
        [tenantId, data.productId, data.destinationWarehouseId])).length > 0;
      let value = 0;
      if (allocation.lines.length) {
        // As uat.30 N-3: units already at the destination without a batch become one opening batch first.
        const [dest] = await client.query('SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3',
          [tenantId, data.productId, data.destinationWarehouseId]);
        if (!destBatched && Number(dest.quantity_on_hand) > 0)
          await client.query(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
            VALUES ($1, $2, $3, $4, NULL, $5, $5, $6, NULL)`,
            [tenantId, data.productId, data.destinationWarehouseId, `OPENING-${ref.slice(0, 12)}`, Number(dest.quantity_on_hand), productCost]);
        for (const l of allocation.lines) {
          const [b] = await client.query('SELECT expiry_date, batch_no FROM inventory_batches WHERE tenant_id = $1 AND id = $2', [tenantId, l.batchId]);
          await client.query(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
            VALUES ($1, $2, $3, $4, $5, $6, $6, $7, NULL)`,
            [tenantId, data.productId, data.destinationWarehouseId, `TRF-${String(b?.batch_no ?? '').slice(0, 40)}`, b?.expiry_date ?? null, l.qty, l.unitCost]);
          value += l.qty * l.unitCost;
        }
      } else {
        value = qty * productCost;
        if (destBatched) // review T-1: even with no known cost, so the units stay sellable there
          await client.query(`INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id)
            VALUES ($1, $2, $3, $4, NULL, $5, $5, $6, NULL)`,
            [tenantId, data.productId, data.destinationWarehouseId, `TRF-${ref.slice(0, 12)}`, qty, productCost]);
      }
      await client.query(`UPDATE shop_inventory SET quantity_on_hand = quantity_on_hand + $1, updated_at = NOW()
        WHERE tenant_id = $2 AND product_id = $3 AND warehouse_id = $4`, [qty, tenantId, data.productId, data.destinationWarehouseId]);
      value = Math.round(value * 100) / 100;
      const unit = value > 0 ? Math.round((value / qty) * 10000) / 10000 : null;
      for (const [w, q, why] of [[data.sourceWarehouseId, -qty, data.reason || 'Transfer out'], [data.destinationWarehouseId, qty, 'Transfer in']] as const)
        await client.query(`INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, user_id, reason, unit_cost, total_cost)
          VALUES ($1, $2, $3, 'Transfer', $4, $5, $6, $7, $8, $9)`,
          [tenantId, data.productId, w, q, ref, data.userId, why, unit, unit == null ? null : Math.round(Number(q) * value / qty * 100) / 100]);
      return { repeated: false };
    });
    if (!result.repeated) {
      invalidateInventorySkuListCache(tenantId);
      const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
      notifyDailyReportUpdated(tenantId).catch(() => {});
    }
    return { referenceId: ref, repeated: result.repeated };
  }

  /**
   * uat.32: the Excel opening stock import, all-or-nothing in one transaction. Imports are serialised per shop. Every line
   * is re-checked inside the transaction: an item that already has stock or any stock movement in that warehouse refuses
   * the whole file (rowErrors), so the same file never loads twice. Each line then posts like an opening adjustment.
   */
  async importOpeningStock(tenantId: string, userId: string,
    lines: { productId: string; warehouseId: string; quantity: number; excelRow: number; sku: string; whCode: string }[]): Promise<number> {
    const batch = `stock-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await this.db.transaction(async (client: any) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenantId + ':stock-import']);
      const rowErrors: { row: number; field?: string; message: string }[] = [];
      for (const l of lines) {
        const [h] = await client.query(
          `SELECT EXISTS (SELECT 1 FROM shop_inventory_movements m WHERE m.tenant_id=$1 AND m.product_id=$2 AND m.warehouse_id=$3)
               OR EXISTS (SELECT 1 FROM shop_inventory i WHERE i.tenant_id=$1 AND i.product_id=$2 AND i.warehouse_id=$3 AND i.quantity_on_hand<>0) AS has_stock`,
          [tenantId, l.productId, l.warehouseId]);
        if (h?.has_stock) rowErrors.push({ row: l.excelRow, field: 'SKU',
          message: `SKU "${l.sku}" already has stock or stock history in warehouse ${l.whCode}. The import is only for opening stock; use a stock count to change it.` });
      }
      if (rowErrors.length) throw Object.assign(new Error('Stock import refused'), { rowErrors });
      for (const l of lines) {
        try {
          await this.adjustLocked(client, tenantId, { productId: l.productId, warehouseId: l.warehouseId, quantity: l.quantity,
            type: 'Adjustment', reason: 'Opening stock (Excel import)', userId, referenceId: `${batch}-${l.excelRow}`, openingLoad: true });
        } catch (e: any) {
          throw Object.assign(e instanceof Error ? e : new Error(String(e)), { excelRow: l.excelRow });
        }
      }
    });
    invalidateInventorySkuListCache(tenantId);
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return lines.length;
  }

  private async adjustLocked(client:any,tenantId:string,data:Parameters<ShopService['adjustInventory']>[1]){
      if(!Number.isFinite(data.quantity)||data.quantity===0)throw Error('A nonzero stock quantity is required');
      if(data.type==='Adjustment' && data.referenceId && !hostedEdition()){
        // Retry keys are scoped to a single tenant and adjustment. Transfers may share a reference.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[tenantId+':adjust:'+data.referenceId]);
        const prior=await client.query("SELECT * FROM shop_inventory_movements WHERE tenant_id=$1 AND type='Adjustment' AND reference_id=$2",[tenantId,data.referenceId]);
        if(prior.length){
          const m=prior[0];
          if(prior.length!==1||m.warehouse_id!==data.warehouseId||m.product_id!==data.productId||Number(m.quantity)!==data.quantity||
            m.user_id!==data.userId||(m.reason??'')!==(data.reason??''))throw Error('Adjustment reference already used');
          return (await client.query('SELECT * FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3',[tenantId,data.productId,data.warehouseId]))[0];
        }
      }
      if(data.type==='Adjustment'&&data.expectedOnHand!=null&&!hostedEdition()){
        const [basis]=await client.query('SELECT quantity_on_hand FROM shop_inventory WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3 FOR UPDATE',[tenantId,data.productId,data.warehouseId]);
        if(!basis||Number(basis.quantity_on_hand)!==data.expectedOnHand)throw Error('Stock changed. Refresh the count before adjusting.');
      }
      // uat.32: the history the posting rule reads, taken before this change writes its movement (stockAdjustmentPosting.ts).
      const { adjustmentOffsetCode, stockHistory } = await import('./stockAdjustmentPosting.js');
      const history = data.type === 'Adjustment' && !data.openingLoad
        ? await stockHistory(client, tenantId, data.productId, data.warehouseId)
        : { shopSold: false, purchased: false, firstInWarehouse: false };
      const batchRows = await client.query(
        `SELECT 1 FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 LIMIT 1`,
        [tenantId, data.productId, data.warehouseId]
      );
      const hasBatches = batchRows.length > 0;

      let updateRes: any[];
      if (data.quantity < 0 && (hasBatches || !hostedEdition())) {
        const allocation=await deductInventoryFefo(
          client,
          tenantId,
          data.productId,
          data.warehouseId,
          -data.quantity,
          data.referenceId || `adj-${Date.now()}`
        );
        if(data.type==='Adjustment'&&!hostedEdition()&&data.firstLot!=null&&
           (allocation.lines[0]?.batchId??'')!==data.firstLot)throw Error('Batch changed. Refresh the stock and review the adjustment.');
        updateRes = await client.query(
          `SELECT * FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3`,
          [tenantId, data.productId, data.warehouseId]
        );
      } else {
        updateRes = await client.query(`
        INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (tenant_id, product_id, warehouse_id)
        DO UPDATE SET quantity_on_hand = shop_inventory.quantity_on_hand + $4, updated_at = NOW()
        RETURNING *
      `, [tenantId, data.productId, data.warehouseId, data.quantity]);
        if (hasBatches && data.quantity > 0) {
          const uc = await fetchUnitCostForProduct(client, tenantId, data.productId);
          await insertReturnRestockBatch(
            client,
            tenantId,
            data.productId,
            data.warehouseId,
            data.quantity,
            uc > 0 ? uc : null,
            data.referenceId || `adj-${Date.now()}`
          );
        }
      }

      if(!hostedEdition()&&data.quantity<0 && Number(updateRes[0].quantity_on_hand)<Number(updateRes[0].quantity_reserved??0))
        throw Error('Insufficient unreserved stock');
      // UAT25 I-02: record on the movement the unit cost the journal below uses (the existing rule: the product's unit
      // cost), so stock reports can value it. With no known cost, nothing is posted and the movement stays unpriced
      // (a missing cost is never treated as zero). Earlier movements are not rewritten.
      const adjUnitCost = await fetchUnitCostForProduct(client, tenantId, data.productId);
      const movementCost = Number(adjUnitCost) > 0 ? Number(adjUnitCost) : null;
      await client.query(`
        INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, user_id, reason, unit_cost, total_cost)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `, [tenantId, data.productId, data.warehouseId, data.type, data.quantity,
        data.referenceId || `adj-${Date.now()}`, data.userId, data.reason,
        movementCost, movementCost == null ? null : Math.round(Number(data.quantity) * movementCost * 100) / 100]);

      // Post the stock change to the General Ledger so the Merchandise Inventory account stays in
      // sync with real stock. The other side follows stockAdjustmentPosting.ts (uat.32, Rafi 27-Dec): opening stock and
      // transfers against Opening Balance Equity (31005), stock losses and gains to Inventory Shrinkage (51002).
      // (Sales and purchase bills post their own inventory entries; this method is only reached from manual
      // adjustments, counts, transfers and imports.)
      const adjValue = Math.round(Math.abs(Number(data.quantity)) * (Number(adjUnitCost) || 0) * 100) / 100;
      if (adjValue > 0) {
        const accounting = getAccountingService();
        const invAccId = await accounting.getOrCreateAccountByCode(
          tenantId, COA.MERCHANDISE_INVENTORY, 'Merchandise Inventory', 'Asset', client
        );
        const offsetCode = adjustmentOffsetCode({ type: data.type, reason: data.reason, quantity: Number(data.quantity), ...history, openingLoad: data.openingLoad, countLine: data.countLine });
        const equityAccId = offsetCode === COA.INVENTORY_SHRINKAGE
          ? await accounting.getOrCreateAccountByCode(tenantId, COA.INVENTORY_SHRINKAGE, 'Inventory Shrinkage', 'Expense', client)
          : await accounting.getOrCreateAccountByCode(tenantId, COA.OPENING_BALANCE_EQUITY, 'Opening Balance Equity', 'Equity', client);
        const ref = `INV-ADJ-${data.referenceId || Date.now()}`;
        const desc = `Inventory ${data.quantity >= 0 ? 'increase' : 'decrease'} (${data.type})${data.reason ? `: ${data.reason}` : ''}`;
        const jRes = await client.query(`
          INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
          VALUES ($1, NOW(), $2, $3, 'Inventory', $4, 'Posted') RETURNING id
        `, [tenantId, ref, desc, data.productId]);
        if (jRes.length > 0) {
          const journalId = jRes[0].id;
          const invIsDebit = Number(data.quantity) >= 0;
          await client.query(
            'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, $5)',
            [tenantId, journalId, invAccId, invIsDebit ? adjValue : 0, invIsDebit ? 0 : adjValue]
          );
          await client.query(
            'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, $5)',
            [tenantId, journalId, equityAccId, invIsDebit ? 0 : adjValue, invIsDebit ? adjValue : 0]
          );
          await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
        }
      }

      return updateRes[0];
  }

  // --- Sales Methods ---
  /**
   * `internal.held` is only for posting a held offline sale (heldSalesService.post): the owner's chosen cash source,
   * and a callback run inside this sale's transaction. Routes never pass it.
   */
  async createSale(tenantId: string, saleData: ShopSale, internal: { held?: HeldPosting } = {}) {
    if (!saleData?.items?.length) {
      throw new Error('Sale must have at least one item');
    }
    let customerId = saleData.customerId ?? null;
    if (customerId === 'walk-in' || customerId === '') customerId = null;
    const salePayload = { ...saleData, customerId };

    // WP-08-Q6: the sale's tax follows the shop's rule (off unless registered). A held offline sale posts as it was rung.
    if (!internal.held) await checkSaleTax(this.db, tenantId, salePayload as any);
    const saleProductIds = [...new Set(salePayload.items.map((i) => i.productId))];
    const blockedForSale = await this.db.query(
      `SELECT name FROM shop_products WHERE tenant_id = $1 AND id = ANY($2::text[]) AND COALESCE(sales_deactivated, FALSE) = TRUE`,
      [tenantId, saleProductIds]
    );
    if (blockedForSale.length > 0) {
      const names = blockedForSale.map((r: any) => r.name).join(', ');
      throw new Error(
        `Cannot sell deactivated SKU(s): ${names}. Open the product in Inventory and turn off "Deactivate for sales" to sell it again.`
      );
    }
    let paymentDetails = Array.isArray(salePayload.paymentDetails) ? salePayload.paymentDetails : [];
    // Normalize padding only at new checkout, before allocation, posting and storage.
    if (!internal.held) {
      if (typeof salePayload.paymentMethod === 'string') salePayload.paymentMethod = salePayload.paymentMethod.trim();
      paymentDetails = paymentDetails.map((p: any) => ({
        ...p,
        ...(typeof p.method === 'string' ? {method:p.method.trim()} : {}),
        ...(typeof p.type === 'string' ? {type:p.type.trim()} : {}),
      }));
      if (Array.isArray(salePayload.paymentDetails)) salePayload.paymentDetails = paymentDetails;
    }
    // UAT F16: khata is the whole sale or nothing. A khata tender beside cash/online ("Multiple") was booked to Cash on
    // Hand with no khata debit (the POS screen always puts the whole amount on khata, but the API took a split).
    const tenderIsKhata = (t: any) => /khata/i.test(String(t?.method ?? t?.type ?? '')) || String(t?.method ?? '') === 'Credit';
    const saleIsKhata = /khata/i.test(String(salePayload.paymentMethod ?? '')) || salePayload.paymentMethod === 'Credit';
    if (paymentDetails.some(tenderIsKhata) && (!saleIsKhata || paymentDetails.some((t: any) => !tenderIsKhata(t)))) {
      throw new Error('Khata cannot be combined with another payment method in one sale: put the whole sale on khata, or take a payment first.');
    }
    const barcodeValue = `SALE|${tenantId}|${salePayload.saleNumber}`;

    let resolvedLoyaltyMemberId: string | null = salePayload.loyaltyMemberId ?? null;
    if (!resolvedLoyaltyMemberId && customerId) {
      const lm = await this.db.query(
        'SELECT id FROM shop_loyalty_members WHERE tenant_id = $1 AND customer_id = $2 LIMIT 1',
        [tenantId, customerId]
      );
      if (lm.length > 0) resolvedLoyaltyMemberId = lm[0].id as string;
    }

    const existingSale = await this.db.query<{ id: string; barcode_value: string | null }>(
      `SELECT id, barcode_value FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2 LIMIT 1`,
      [tenantId, salePayload.saleNumber]
    );
    if (existingSale.length > 0) {
      const row = existingSale[0];
      const bc = row.barcode_value || `SALE|${tenantId}|${salePayload.saleNumber}`;
      return { id: row.id, barcode_value: bc, duplicate: true as const };
    }

    // A queued offline sale already held for the owner: answer from the held entry (never post it twice).
    if (!internal.held && heldSaleReviewOn() && isOfflineReplay(salePayload.saleNumber)) {
      const held = await findHeld(this.db, tenantId, salePayload.saleNumber);
      if (held) {
        await bumpHeld(this.db, tenantId, held.id);
        if (held.status === 'posted' && held.posted_sale_id) return { id: held.posted_sale_id, barcode_value: barcodeValue, duplicate: true as const };
        throw heldRefusal(held);
      }
    }

    // Validate before any mutation. Already held sales keep their original allocation.
    const split = internal.held ? null : allocateSplit(paymentDetails, salePayload.grandTotal,
      salePayload.totalPaid, salePayload.changeDue);
    if (!internal.held && paymentDetails.some((p:any) => p.grossTender !== undefined &&
      (!split || String(p.method ?? p.type).trim().toLowerCase() !== 'cash'))) {
      throw Error('Unexpected gross tender metadata.');
    }
    if (split) salePayload.paymentDetails = paymentDetails = split;

    let result: { id: string; barcode_value: string };
    try {
    result = await this.db.transaction(async (client) => {
      // Pin one active tenant-owned link per split leg. Never fall back to cash for an unknown card.
      if (split) for (const p of [...paymentDetails].sort((a,b) =>
        String(a.bankAccountId ?? a.chartAccountId).localeCompare(String(b.bankAccountId ?? b.chartAccountId)))) {
        const cash = String(p.method ?? p.type).trim().toLowerCase() === 'cash';
        if (!cash && !p.bankAccountId && !p.chartAccountId) throw Error('Select a linked noncash payment account.');
        const links = await client.query(
          `SELECT b.id FROM shop_bank_accounts b JOIN accounts a ON a.tenant_id=b.tenant_id AND a.id=b.chart_account_id
           WHERE b.tenant_id=$1 AND b.is_active AND COALESCE(a.is_active, TRUE) AND a.type='Asset'
             AND (b.account_type='Cash')=$2 AND ($3::text IS NULL OR b.id::text=$3)
             AND ($4::text IS NULL OR a.id::text=$4) FOR SHARE OF a FOR NO KEY UPDATE OF b`,
          [tenantId, cash, p.bankAccountId ?? null, p.chartAccountId ?? null]);
        if (links.length !== 1) throw Error('Check the linked split payment account.');
        p.bankAccountId = links[0].id;
      }
      // UAT F11 (Simple): a sale's cash goes into exactly one drawer, derived and checked here (the client's shiftId is a
      // request: unknown → 400, closed → 409, another cashier's → 403; none → the seller's own open shift, else refused).
      // A non-cash sale needs no shift; one it names is checked the same way. Shift and terminal come from the shift row.
      let shiftId: string | null = salePayload.shiftId ?? null;
      let terminalId: string | null = salePayload.terminalId ?? null;
      let heldSource: { cashSource: string | null; note: string | null } | null = null;
      if (internal.held) {
        // Posting a held offline sale: where the owner says its cash is. Never the closed shift it was rung in.
        const hp = internal.held;
        shiftId = null;
        terminalId = null;
        if (hp.mode === 'drawer') {
          const drawer = await resolveCounterDrawer(client, tenantId, hp.ownerId, 'admin', hp.shiftId, 'sale');
          shiftId = drawer.id;
          terminalId = drawer.terminal_id;
          heldSource = { cashSource: 'drawer', note: null };
        } else if (hp.mode === 'safe') {
          heldSource = { cashSource: 'safe', note: hp.note };
        } else if (hp.mode === 'closed_shift') {
          heldSource = { cashSource: 'closed_shift', note: 'Cash counted in the overage of the closed shift it was rung in' };
        } else {
          heldSource = { cashSource: null, note: null };
        }
      } else if (counterCashRuleApplies()) {
        const cashIn = await saleCashAmount(client, tenantId, { paymentMethod: salePayload.paymentMethod, paymentDetails, grandTotal: Number(salePayload.grandTotal) || 0 });
        if (cashIn > 0 || shiftId) {
          const drawer = await resolveCounterDrawer(client, tenantId, salePayload.userId, salePayload.userRole, shiftId, 'sale');
          shiftId = drawer.id;
          terminalId = drawer.terminal_id ?? terminalId;
        } else if (salePayload.userId) {
          const own = await client.query(
            `SELECT id, terminal_id FROM cashier_shifts WHERE tenant_id = $1 AND cashier_id = $2 AND status = 'open'`,
            [tenantId, salePayload.userId]
          );
          if (own.length === 1) {
            shiftId = own[0].id;
            terminalId = own[0].terminal_id ?? terminalId;
          } else if (!own.length) {
            // WP-21: a non-cash sale still belongs to the open day (its Day Summary), when there is one.
            const day = await openDay(client, tenantId);
            if (day) {
              shiftId = day.id;
              terminalId = day.terminal_id ?? terminalId;
            }
          }
        }
      } else if (shiftId) {
        // Optional shift in Cloud and Network. A named drawer must still be
        // open at commit. Existing sale numbers have already returned above.
        const drawer = await resolveCounterDrawer(client, tenantId, salePayload.userId, salePayload.userRole, shiftId, 'sale');
        if (terminalId && drawer.terminal_id && drawer.terminal_id !== terminalId)
          throw new CashDrawerRefused('DRAWER_MISMATCH', 'The shift belongs to another counter.', 409);
        terminalId = drawer.terminal_id ?? terminalId;
      }
      const saleRes = await client.query(`
        INSERT INTO shop_sales (
          tenant_id, branch_id, terminal_id, user_id, customer_id,
          loyalty_member_id, sale_number, subtotal, tax_total,
          discount_total, grand_total, total_paid, change_due,
          payment_method, payment_details, shift_id, barcode_value
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        RETURNING id
      `, [
        tenantId,
        salePayload.branchId ?? null,
        terminalId,
        salePayload.userId ?? null,
        customerId,
        resolvedLoyaltyMemberId,
        salePayload.saleNumber,
        salePayload.subtotal,
        salePayload.taxTotal,
        salePayload.discountTotal,
        salePayload.grandTotal,
        salePayload.totalPaid,
        salePayload.changeDue,
        salePayload.paymentMethod ?? 'Cash',
        JSON.stringify(paymentDetails),
        shiftId,
        barcodeValue
      ]);

      const saleId = saleRes[0].id;

      const itemsWithCost: ShopSaleItem[] = [];
      for (const item of salePayload.items) {
        const fallbackUnitCost = await fetchUnitCostForProduct(client, tenantId, item.productId);

        const warehouseId = await resolveWarehouseForSaleDeduction(
          client,
          tenantId,
          item.productId,
          item.quantity,
          salePayload.branchId ?? null
        );

        if (!warehouseId) {
          const productRows = await client.query(
            'SELECT name FROM shop_products WHERE tenant_id = $1 AND id = $2 LIMIT 1',
            [tenantId, item.productId]
          );
          const productName = productRows[0]?.name || item.productId;
          let totalSellable = 0;
          const whRows = await client.query(
            'SELECT id FROM shop_warehouses WHERE tenant_id = $1',
            [tenantId]
          );
          for (const wh of whRows as { id: string }[]) {
            totalSellable += await getSellableQuantityForWarehouse(
              client,
              tenantId,
              item.productId,
              wh.id
            );
          }
          const rounded = Math.max(0, Math.round(totalSellable * 100) / 100);
          throw new Error(
            `Insufficient stock for "${productName}". Sellable across all warehouses: ${rounded}, requested: ${item.quantity}. ` +
              'Transfer stock to your POS branch warehouse in Inventory, or reduce quantity.'
          );
        }

        let unitCostForLine = fallbackUnitCost;
        let batchLines: { batchId: string; qty: number; unitCost: number }[] = [];
        try {
          const fefo = await deductInventoryFefo(
            client,
            tenantId,
            item.productId,
            warehouseId,
            item.quantity,
            saleId
          );
          if (fefo.weightedUnitCost != null && fefo.weightedUnitCost > 0) {
            unitCostForLine = fefo.weightedUnitCost;
          }
          batchLines = fefo.lines;
        } catch (e: any) {
          throw new Error(e?.message || String(e));
        }

        itemsWithCost.push({ ...item, unitCostAtSale: unitCostForLine });

        const costSnapshot =
          Number.isFinite(unitCostForLine) && unitCostForLine >= 0 ? unitCostForLine : null;
        const cat = await fetchSaleLineCategorySnapshot(client, tenantId, item.productId);
        const itemRow = await client.query(`
          INSERT INTO shop_sale_items (tenant_id, sale_id, product_id, quantity, unit_price, tax_amount, discount_amount, subtotal, unit_cost_at_sale,
            category_id_at_sale, category_name_at_sale, subcategory_id_at_sale, subcategory_name_at_sale, category_snapshot_source)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'sale')
          RETURNING id
        `, [tenantId, saleId, item.productId, item.quantity, item.unitPrice, item.taxAmount, item.discountAmount, item.subtotal, costSnapshot,
          cat.categoryId, cat.categoryName, cat.subcategoryId, cat.subcategoryName]);
        // WP-17b: keep the batches FEFO chose, so a reversal puts the units back where they came from.
        // This only records the decision; stock, costs and the journal are unchanged.
        for (const bl of batchLines) {
          if (!(bl.qty > 0) || !warehouseId) continue;
          await client.query(
            `INSERT INTO sale_batch_allocations (tenant_id, sale_item_id, batch_id, warehouse_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)`,
            [tenantId, itemRow[0].id, bl.batchId, warehouseId, bl.qty, bl.unitCost]
          );
        }

        if (warehouseId) {
          const unitCost: number | null = unitCostForLine > 0 ? unitCostForLine : null;
          const totalCost: number | null = unitCost != null ? unitCost * item.quantity : null;
          await client.query(`
            INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, user_id, unit_cost, total_cost)
            VALUES ($1, $2, $3, 'Sale', $4, $5, $6, $7, $8)
          `, [tenantId, item.productId, warehouseId, -item.quantity, saleId, salePayload.userId, unitCost, totalCost]);
        }
      }

      if (resolvedLoyaltyMemberId) {
        const pointsEarned = Math.floor(salePayload.grandTotal / 100);
        await client.query(`
          UPDATE shop_loyalty_members
          SET points_balance = points_balance + $1,
              lifetime_points = lifetime_points + $1,
              total_spend = total_spend + $2,
              visit_count = visit_count + 1
          WHERE id = $3 AND tenant_id = $4
        `, [pointsEarned, salePayload.grandTotal, resolvedLoyaltyMemberId, tenantId]);
        await client.query(`UPDATE shop_sales SET points_earned = $1 WHERE id = $2 AND tenant_id = $3`, [pointsEarned, saleId, tenantId]);
      }

      if (salePayload.paymentDetails && Array.isArray(salePayload.paymentDetails)) {
        // Only record the actual sale amount (grandTotal) in bank accounts, not the full tendered amount.
        // If customer pays 1000 for a 250 item, only 250 goes into the cash account.
        // The 750 change/refund is physical cash returned and should NOT inflate the books.
        let remainingToAllocate = salePayload.grandTotal;
        for (const payment of salePayload.paymentDetails) {
          if (remainingToAllocate <= 0) break;
          if (payment.grossTender != null && payment.amount === 0) continue;
          const effectiveAmount = Math.min(payment.amount, remainingToAllocate);
          remainingToAllocate -= effectiveAmount;
          let bankId = payment.bankAccountId as string | undefined;
          if (!bankId && payment.chartAccountId) {
            const linked = await client.query(
              `SELECT id FROM shop_bank_accounts
               WHERE tenant_id = $1 AND chart_account_id = $2 AND is_active = TRUE LIMIT 1`,
              [tenantId, payment.chartAccountId]
            );
            if (linked.length > 0) bankId = linked[0].id;
          }
          if (bankId) {
            await client.query(`
              UPDATE shop_bank_accounts 
              SET balance = COALESCE(balance, 0) + $1, updated_at = NOW() 
              WHERE id = $2 AND tenant_id = $3
            `, [effectiveAmount, bankId, tenantId]);
          }
        }
      }

      await this.postSaleToAccounting(client, saleId, tenantId, { ...salePayload, items: itemsWithCost });

      // --- UPDATE BUDGET ACTUALS (if customer linked) ---
      if (customerId) {
        try {
          const { getBudgetService } = await import('./budgetService.js');
          await getBudgetService().updatePosActuals(client, tenantId, customerId, salePayload.items.map(i => ({
            productId: i.productId,
            quantity: i.quantity,
            subtotal: i.subtotal
          })));
        } catch (budgetErr) {
          console.error('⚠️ Failed to update POS budget actuals:', budgetErr);
        }
      }

      // --- Khata / Credit: add debit entry to khata_ledger (customer credit system)
      const isKhata = (salePayload.paymentMethod || '').toLowerCase().includes('khata');
      if (isKhata && customerId && salePayload.grandTotal > 0) {
        await client.query(
          `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note)
           VALUES ($1, $2, $3, 'debit', $4, $5)`,
          [tenantId, customerId, saleId, salePayload.grandTotal, `Sale ${salePayload.saleNumber}`]
        );
      }

      if (internal.held) {
        await client.query(
          `UPDATE shop_sales SET rung_at = $1, held_sale_id = $2, cash_source = $3, cash_source_note = $4 WHERE tenant_id = $5 AND id = $6`,
          [internal.held.rungAt ?? null, internal.held.heldId, heldSource?.cashSource ?? null, heldSource?.note ?? null, tenantId, saleId]
        );
        if (heldSource?.cashSource === 'safe') {
          // WP-21-D5: the owner says this sale's cash is in the safe: it goes to Cash in Safe, not a drawer's cash account.
          const js = await client.query(`SELECT id FROM journal_entries WHERE tenant_id = $1 AND source_module = 'POS' AND source_id = $2`, [tenantId, saleId]);
          for (const j of js) await routeJournalToSafe(client, tenantId, j.id);
        }
        await internal.held.inTransaction(client, saleId);
      }

      return { id: saleId, barcode_value: barcodeValue };
    });
    } catch (e) {
      // A queued offline sale no drawer can take now (its shift closed meanwhile, …): hold it for the owner, book nothing.
      if (!internal.held && heldSaleReviewOn() && e instanceof CashDrawerRefused && HOLD_CODES.has(e.code) && isOfflineReplay(salePayload.saleNumber)) {
        throw heldRefusal(await recordHeld(this.db, tenantId, salePayload, e));
      }
      throw e;
    }

    // Fire-and-forget: update popularity scores outside the transaction
    this.recalculatePopularityScores(tenantId).catch(err => console.error('PopScore Error:', err));

    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    notifyDailyReportUpdated(tenantId, 'sale_created').catch(() => {});
    invalidateInventorySkuListCache(tenantId);
    this.invalidateDashboardOverviewCache(tenantId);

    return result;
  }

  // Double-entry accounting for Sales
  private async postSaleToAccounting(client: any, saleId: string, tenantId: string, saleData: ShopSale) {
    const journalIdResult = await client.query(`
      INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
      VALUES ($1, NOW(), $2, $3, 'POS', $4, 'Posted')
      RETURNING id
    `, [tenantId, saleData.saleNumber, `Sale ${saleData.saleNumber}`, saleId]);

    if (journalIdResult.length === 0) return; // Silent return for missing tables if not migrated yet
    const journalId = journalIdResult[0].id;

    const accounting = getAccountingService();
    const getAcc = (code: string, name: string, type: 'Asset' | 'Liability' | 'Equity' | 'Income' | 'Expense') =>
      accounting.getOrCreateAccountByCode(tenantId, code, name, type, client);

    const isCredit = saleData.paymentMethod === 'Credit';
    const isKhata = (saleData.paymentMethod || '').toLowerCase().includes('khata');

    // Revenue Ledger (Credit) – 41001 Retail Sales: the sale net of its sales tax; the tax (WP-08-Q6, only when the
    // shop is registered, checked in createSale) to 21104 Sales Tax Payable. An untaxed sale posts as before.
    const saleTax = Math.round((Number(saleData.taxTotal) || 0) * 100) / 100;
    const revenueAcc = await getAcc(COA.RETAIL_SALES, 'Retail Sales', 'Income');
    await client.query(
      'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)',
      [tenantId, journalId, revenueAcc, Math.round((Number(saleData.grandTotal) - saleTax) * 100) / 100]
    );
    if (saleTax > 0) {
      const taxAcc = await getAcc(COA.TAX_PAYABLE, 'Sales Tax Payable', 'Liability');
      await client.query(
        'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)',
        [tenantId, journalId, taxAcc, saleTax]
      );
    }

    // Asset/Cash Ledger (Debit)
    if (isCredit || isKhata) {
      if (!saleData.customerId) throw new Error('Customer required for credit sale');
      const arAcc = await getAcc(COA.TRADE_RECEIVABLES, 'Trade Receivables', 'Asset');
      await client.query(
        'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)',
        [tenantId, journalId, arAcc, saleData.grandTotal]
      );
      // customer_balance: legacy POS "Credit" only (khata uses khata_ledger for customer balance)
      if (isCredit && !isKhata) {
        await client.query(`
        INSERT INTO customer_balance (tenant_id, customer_id, balance) VALUES ($1, $2, $3)
        ON CONFLICT (tenant_id, customer_id) DO UPDATE SET balance = customer_balance.balance + $3, updated_at = NOW()
      `, [tenantId, saleData.customerId, saleData.grandTotal]);
      }
    } else {
      const payments = Array.isArray(saleData.paymentDetails) ? saleData.paymentDetails : [{ method: 'Cash', amount: saleData.grandTotal }];
      let remainingToAllocate = saleData.grandTotal;

      for (const p of payments) {
        if (remainingToAllocate <= 0) break;
        if (p.grossTender != null && p.amount === 0) continue;
        const effectiveAmount = Math.min(p.amount, remainingToAllocate);
        remainingToAllocate -= effectiveAmount;

        let debitAccId;
        if (p.chartAccountId) {
          const accRows = await client.query(
            `SELECT id, type, code FROM accounts
             WHERE id = $1 AND tenant_id = $2 AND COALESCE(is_active, TRUE) = TRUE`,
            [p.chartAccountId, tenantId]
          );
          if (accRows.length === 0) throw new Error('Payment account not found in Chart of Accounts.');
          if (accRows[0].type !== 'Asset') {
            throw new Error('POS payment account must be an Asset account from Chart of Accounts.');
          }
          debitAccId = p.chartAccountId;
        } else if (p.bankAccountId) {
          const [bank] = await client.query(
            'SELECT name, account_type, chart_account_id FROM shop_bank_accounts WHERE id = $1 AND tenant_id = $2',
            [p.bankAccountId, tenantId]
          );
          if (bank?.chart_account_id) {
            debitAccId = bank.chart_account_id;
          } else {
            const accCode = bank?.account_type === 'Cash' ? COA.CASH_ON_HAND : COA.MAIN_BANK;
            const accName = bank?.account_type === 'Cash' ? 'Cash on Hand' : 'Main Bank Account';
            debitAccId = await getAcc(accCode, accName, 'Asset');
          }
        } else {
          const cashBank = await client.query(
            `SELECT chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND account_type = 'Cash' AND is_active = TRUE ORDER BY name LIMIT 1`,
            [tenantId]
          );
          if (cashBank.length > 0 && cashBank[0].chart_account_id) {
            debitAccId = cashBank[0].chart_account_id;
          } else {
            debitAccId = await getAcc(COA.CASH_ON_HAND, 'Cash on Hand', 'Asset');
          }
        }

        await client.query(
          'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)',
          [tenantId, journalId, debitAccId, effectiveAmount]
        );
      }
    }

    // COGS vs Inventory: only per-line snapshot at sale time (never re-read shop_products — keeps books stable if costs change later)
    let totalCogs = 0;
    for (const item of saleData.items) {
      const uc = typeof item.unitCostAtSale === 'number' ? item.unitCostAtSale : NaN;
      const unitCost = Number.isFinite(uc) && uc >= 0 ? uc : 0;
      if (unitCost > 0) totalCogs += unitCost * item.quantity;
    }

    if (totalCogs > 0) {
      const cogsAcc = await getAcc(COA.COST_OF_GOODS_SOLD, 'Cost of Goods Sold', 'Expense');
      const invAssetAcc = await getAcc(COA.MERCHANDISE_INVENTORY, 'Merchandise Inventory', 'Asset');

      // Debit COGS
      await client.query(
        'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)',
        [tenantId, journalId, cogsAcc, totalCogs]
      );
      // Credit Inventory
      await client.query(
        'INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)',
        [tenantId, journalId, invAssetAcc, totalCogs]
      );
    }

    // Invalidate report aggregates
    await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
  }

  async getSales(tenantId: string, options?: { days?: number | null; hybridBuyer?:boolean; branch?:string }) {
    const d = options?.days;
    const hasWindow = d != null && Number.isFinite(d) && d > 0;
    const since = hasWindow
      ? (() => {
          const t = new Date();
          const daysN = Math.min(3650, Math.max(1, Math.floor(Number(d))));
          t.setDate(t.getDate() - daysN);
          return t;
        })()
      : null;
    const posDateClause = hasWindow && since ? 'AND s.created_at >= $2' : '';
    const showBuyer=options?.hybridBuyer && process.env.MYSHOP_HYBRID_ENABLED==='true' &&
      ['simple','network-main'].includes(process.env.MYSHOP_MODE||'') &&
      (await this.db.query("SELECT to_regclass('hybrid.dispatch') IS NOT NULL AS installed"))[0]?.installed;
    const mobileDateClause = hasWindow && since ? 'AND o.created_at >= $2' : '';
    const params: unknown[] = hasWindow && since ? [tenantId, since] : [tenantId];
    const buyer=showBuyer?`COALESCE(c.name,(SELECT o.request->'contact'->>'name'
      FROM hybrid.orders o JOIN hybrid.dispatch d USING(tenant,branch,id) JOIN hybrid.mapping m USING(tenant,branch)
      WHERE m.local_tenant=s.tenant_id AND m.local_branch=s.branch_id AND d.stage='invoiced'
        AND d.ticket->>'sale'=s.id::text AND s.payment_method='Hybrid COD'
        AND ($${params.push(options?.branch||null)}::text IS NULL OR s.branch_id=$${params.length})))`:'c.name';
    return this.db.query(
      `
      SELECT 
        s.id, s.tenant_id as "tenantId", s.branch_id as "branchId", s.terminal_id as "terminalId", 
        s.user_id as "userId", s.customer_id as "customerId", s.loyalty_member_id as "loyaltyMemberId", 
        s.sale_number as "saleNumber", s.subtotal, s.tax_total as "taxTotal", 
        s.discount_total as "discountTotal", s.grand_total as "grandTotal", 
        s.total_paid as "totalPaid", s.change_due as "changeDue", 
        s.payment_method as "paymentMethod", s.payment_details as "paymentDetails", 
        s.status, s.points_earned as "pointsEarned", s.points_redeemed as "pointsRedeemed", 
        s.created_at as "createdAt", s.updated_at as "updatedAt",
        s.barcode_value as "barcodeValue", s.reprint_count as "reprintCount", s.printed_at as "printedAt",
        ${buyer} as "customerName", b.name as "branchName", u.name as "cashierName",
        COALESCE(cs.id, s.shift_id) as "shiftId", 'POS' as source,
        s.correction_status as "correctionStatus", s.reverses_id as "reversesId", s.reversed_by_id as "reversedById",
        COALESCE((
          SELECT json_agg(json_build_object(
            'productId', si.product_id,
            'name', COALESCE(p.name, 'Unknown Product'),
            'quantity', si.quantity,
            'unitPrice', si.unit_price,
            'taxAmount', si.tax_amount,
            'discountAmount', si.discount_amount,
            'subtotal', si.subtotal,
            'unitCostAtSale', si.unit_cost_at_sale
          ))
          FROM shop_sale_items si
          LEFT JOIN shop_products p ON si.product_id = p.id AND p.tenant_id = $1
          WHERE si.sale_id = s.id AND si.tenant_id = $1
        ), '[]'::json) as items
      FROM shop_sales s
      LEFT JOIN contacts c ON s.customer_id = c.id AND c.tenant_id = $1
      LEFT JOIN shop_branches b ON s.branch_id = b.id AND b.tenant_id = $1
      LEFT JOIN users u ON s.user_id = u.id AND u.tenant_id = $1
      LEFT JOIN cashier_shifts cs ON s.shift_id = cs.id AND cs.tenant_id = $1
      WHERE s.tenant_id = $1 ${posDateClause}
      
      UNION ALL
      
      SELECT 
        o.id, o.tenant_id as "tenantId", o.branch_id as "branchId", NULL as "terminalId", 
        NULL as "userId", o.customer_id as "customerId", o.loyalty_member_id as "loyaltyMemberId", 
        o.order_number as "saleNumber", o.subtotal, o.tax_total as "taxTotal", 
        o.discount_total as "discountTotal", o.grand_total as "grandTotal", 
        o.grand_total as "totalPaid", 0 as "changeDue", 
        o.payment_method as "paymentMethod", NULL as "paymentDetails", 
        o.status, COALESCE(o.points_earned, 0) as "pointsEarned", 0 as "pointsRedeemed", 
        o.created_at as "createdAt", o.updated_at as "updatedAt",
        NULL as "barcodeValue", 0 as "reprintCount", NULL as "printedAt",
        mc.name as "customerName", b.name as "branchName", NULL as "cashierName",
        NULL as "shiftId", 'Mobile' as source,
        NULL as "correctionStatus", NULL as "reversesId", NULL as "reversedById",
        COALESCE((
          SELECT json_agg(json_build_object(
            'productId', oi.product_id,
            'name', oi.product_name,
            'quantity', oi.quantity,
            'unitPrice', oi.unit_price,
            'taxAmount', oi.tax_amount,
            'discountAmount', oi.discount_amount,
            'subtotal', oi.subtotal,
            'unitCostAtSale', oi.unit_cost_at_sale
          ))
          FROM mobile_order_items oi
          WHERE oi.order_id = o.id AND oi.tenant_id = $1
        ), '[]'::json) as items
      FROM mobile_orders o
      LEFT JOIN mobile_customers mc ON o.customer_id = mc.id AND mc.tenant_id = $1
      LEFT JOIN shop_branches b ON o.branch_id = b.id AND b.tenant_id = $1
      WHERE o.tenant_id = $1 AND o.status = 'Delivered' ${mobileDateClause}
      ORDER BY "createdAt" DESC
    `,
      params
    );
  }

  // --- Loyalty Methods ---
  /**
   * Lists loyalty members joined to contacts, with optional mobile app account id (same phone).
   * Ensures every mobile_customers row has a matching loyalty + contact row (backfill for users who
   * registered without ordering or before auto-enrollment existed).
   */
  async getLoyaltyMembers(tenantId: string, options?: { skipEnrollmentBackfill?: boolean }) {
    if (!options?.skipEnrollmentBackfill) {
      const needsEnrollment = await this.db.query(
        `SELECT mc.phone, mc.name
         FROM mobile_customers mc
         WHERE mc.tenant_id = $1
           AND NULLIF(trim(mc.phone), '') IS NOT NULL
           AND NOT EXISTS (
             SELECT 1
             FROM shop_loyalty_members m
             INNER JOIN contacts c ON c.id = m.customer_id AND c.tenant_id = mc.tenant_id
             WHERE m.tenant_id = mc.tenant_id
               AND regexp_replace(COALESCE(mc.phone, ''), '[^0-9]', '', 'g') = regexp_replace(COALESCE(c.contact_no, ''), '[^0-9]', '', 'g')
               AND length(regexp_replace(COALESCE(mc.phone, ''), '[^0-9]', '', 'g')) > 0
           )
         LIMIT 25`,
        [tenantId]
      );
      for (const row of needsEnrollment) {
        try {
          await this.ensureLoyaltyMemberForMobileUser(tenantId, {
            phone: row.phone,
            name: row.name || 'Customer',
            email: null,
          });
        } catch {
          // Best-effort; list still loads for other members
        }
      }
    }

    return this.db.query(
      `
      SELECT m.*, c.name AS customer_name, c.contact_no, c.address AS email,
             mc.id AS mobile_customer_id
      FROM shop_loyalty_members m
      INNER JOIN contacts c ON m.customer_id = c.id AND c.tenant_id = $1
      LEFT JOIN mobile_customers mc ON mc.tenant_id = $1
        AND regexp_replace(COALESCE(mc.phone, ''), '[^0-9]', '', 'g') = regexp_replace(COALESCE(c.contact_no, ''), '[^0-9]', '', 'g')
        AND length(regexp_replace(COALESCE(mc.phone, ''), '[^0-9]', '', 'g')) > 0
      WHERE m.tenant_id = $1
      ORDER BY c.name ASC
    `,
      [tenantId]
    );
  }

  async createLoyaltyMember(tenantId: string, data: any) {
    const phoneParsed = parsePakistanMobile(data.phone || '');
    if (!phoneParsed.ok) {
      throw new Error(`Invalid phone: ${phoneParsed.message}`);
    }
    const phone = pakistanMobileDigitsToE164(phoneParsed.digits);

    return this.db.transaction(async (client) => {
      let customerId = data.customerId;

      if (!customerId) {
        let existing = await client.query(
          'SELECT id FROM contacts WHERE tenant_id = $1 AND contact_no = $2 LIMIT 1',
          [tenantId, phone]
        );
        if (existing.length === 0) {
          existing = await client.query(
            `SELECT id FROM contacts WHERE tenant_id = $1 AND contact_no IS NOT NULL
             AND regexp_replace(COALESCE(contact_no, ''), '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g')
             AND length(regexp_replace($2, '[^0-9]', '', 'g')) > 0
             LIMIT 1`,
            [tenantId, phone]
          );
        }
        if (existing.length > 0) customerId = existing[0].id;
      }

      if (customerId) {
        const memberRow = await client.query(
          'SELECT id FROM shop_loyalty_members WHERE tenant_id = $1 AND customer_id = $2 LIMIT 1',
          [tenantId, customerId]
        );
        if (memberRow.length > 0) {
          throw new Error('A loyalty member with this phone number already exists.');
        }
      }

      if (!customerId) {
        const newContactId = `contact_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        await client.query(`
          INSERT INTO contacts (id, tenant_id, name, type, contact_no, address)
          VALUES ($1, $2, $3, 'Customer', $4, $5) RETURNING id
        `, [newContactId, tenantId, data.name, phone, data.email]);
        customerId = newContactId;
      }

      const res = await client.query(`
        INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number, tier, status)
        VALUES ($1, $2, $3, 'Silver', 'Active') RETURNING id
      `, [tenantId, customerId, data.cardNumber || `L-${Date.now()}`]);
      return res[0].id;
    });
  }

  /**
   * Ensure a loyalty member exists for a mobile app user: resolve or create a contact by phone, then insert membership if missing.
   * Idempotent — safe on registration and on first order (legacy users who were never enrolled).
   */
  async ensureLoyaltyMemberForMobileUser(
    tenantId: string,
    data: { phone: string; name: string; email?: string | null }
  ): Promise<string | null> {
    const { getCustomerIdentityService } = await import('./customerIdentityService.js');
    const e164 = getCustomerIdentityService().normalizeInputToE164(data.phone || '');
    const phone = (e164 || (data.phone || '').trim()).trim();
    if (!phone) return null;

    return this.db.transaction(async (client: any) => {
      let customerId: string;

      let existing = await client.query(
        'SELECT id FROM contacts WHERE tenant_id = $1 AND contact_no = $2 LIMIT 1',
        [tenantId, phone]
      );
      if (existing.length === 0) {
        existing = await client.query(
          `SELECT id FROM contacts WHERE tenant_id = $1 AND contact_no IS NOT NULL
           AND regexp_replace(COALESCE(contact_no, ''), '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g')
           AND length(regexp_replace($2, '[^0-9]', '', 'g')) > 0
           LIMIT 1`,
          [tenantId, phone]
        );
      }
      if (existing.length > 0) {
        customerId = existing[0].id;
      } else {
        const newContactId = `contact_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const newContact = await client.query(`
          INSERT INTO contacts (id, tenant_id, name, type, contact_no, address)
          VALUES ($1, $2, $3, 'Customer', $4, $5) RETURNING id
        `, [newContactId, tenantId, data.name || 'Customer', phone, data.email || null]);
        customerId = newContact[0].id;
      }

      const already = await client.query(
        'SELECT id FROM shop_loyalty_members WHERE tenant_id = $1 AND customer_id = $2',
        [tenantId, customerId]
      );
      if (already.length > 0) {
        return already[0].id as string;
      }

      const digits = phone.replace(/\D/g, '');
      const baseCard = `L-${digits.slice(-8) || '00000000'}`;
      for (let attempt = 0; attempt < 5; attempt++) {
        const cardNumber = attempt === 0 ? baseCard : `${baseCard}-${attempt}`;
        try {
          const res = await client.query(`
            INSERT INTO shop_loyalty_members (tenant_id, customer_id, card_number, tier, status)
            VALUES ($1, $2, $3, 'Silver', 'Active') RETURNING id
          `, [tenantId, customerId, cardNumber]);
          return res[0].id as string;
        } catch (e: any) {
          if (e?.code === '23505' && attempt < 4) {
            continue;
          }
          const retry = await client.query(
            'SELECT id FROM shop_loyalty_members WHERE tenant_id = $1 AND customer_id = $2',
            [tenantId, customerId]
          );
          if (retry.length > 0) return retry[0].id as string;
          throw e;
        }
      }
      throw new Error('Could not create loyalty member');
    });
  }

  async updateLoyaltyMember(tenantId: string, memberId: string, data: any) {
    const sets: string[] = [];
    const vals: any[] = [];

    if (data.cardNumber !== undefined || data.card_number !== undefined) {
      sets.push(`card_number = $${vals.length + 1}`);
      vals.push(data.cardNumber ?? data.card_number);
    }
    if (data.tier !== undefined) {
      sets.push(`tier = $${vals.length + 1}`);
      vals.push(data.tier);
    }
    if (data.status !== undefined) {
      sets.push(`status = $${vals.length + 1}`);
      vals.push(data.status);
    }
    if (data.pointsBalance !== undefined || data.points_balance !== undefined) {
      sets.push(`points_balance = $${vals.length + 1}`);
      vals.push(Number(data.pointsBalance ?? data.points_balance));
    }
    if (data.lifetimePoints !== undefined || data.lifetime_points !== undefined) {
      sets.push(`lifetime_points = $${vals.length + 1}`);
      vals.push(Number(data.lifetimePoints ?? data.lifetime_points));
    }
    if (data.totalSpend !== undefined || data.total_spend !== undefined) {
      sets.push(`total_spend = $${vals.length + 1}`);
      vals.push(data.totalSpend ?? data.total_spend);
    }
    if (data.visitCount !== undefined || data.visit_count !== undefined) {
      sets.push(`visit_count = $${vals.length + 1}`);
      vals.push(Number(data.visitCount ?? data.visit_count));
    }
    if (data.mobileCustomerVerified !== undefined || data.mobile_customer_verified !== undefined) {
      sets.push(`mobile_customer_verified = $${vals.length + 1}`);
      vals.push(Boolean(data.mobileCustomerVerified ?? data.mobile_customer_verified));
    }

    if (sets.length === 0) {
      return this.db.query(
        'SELECT * FROM shop_loyalty_members WHERE id = $1 AND tenant_id = $2',
        [memberId, tenantId]
      );
    }

    const midIdx = vals.length + 1;
    const tidIdx = vals.length + 2;
    vals.push(memberId, tenantId);
    return this.db.query(
      `UPDATE shop_loyalty_members SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${midIdx} AND tenant_id = $${tidIdx} RETURNING *`,
      vals
    );
  }

  async deleteLoyaltyMember(tenantId: string, memberId: string) {
    return this.db.query('DELETE FROM shop_loyalty_members WHERE id = $1 AND tenant_id = $2', [memberId, tenantId]);
  }

  /**
   * Current loyalty balance for a mobile customer (verified POS identity only).
   * points_value uses shop_policies.loyalty_redemption_ratio (PKR equivalent for outstanding points).
   */
  async getLoyaltyPointsForMobileCustomer(
    tenantId: string,
    mobileCustomerId: string
  ): Promise<{
    user_id: string;
    total_points: number;
    points_value: number;
    redemption_ratio: number;
    last_updated: string | null;
    tier: string | null;
  }> {
    const identities = await this.db.query(
      `SELECT mc.id, m.points_balance, m.updated_at, m.tier
       FROM mobile_customers mc
       LEFT JOIN shop_loyalty_members m ON m.tenant_id=mc.tenant_id
          AND m.customer_id=(${verifiedPosContact}) AND m.status='Active'
       WHERE mc.tenant_id=$1 AND mc.id=$2`,
      [tenantId, mobileCustomerId]
    );
    if (!identities.length) throw new Error('Customer not found');
    let totalPoints = 0;
    let lastUpdated: string | null = null;
    let tier: string | null = null;
    if (identities.length === 1 && identities[0].points_balance != null) {
      const member = identities[0];
      totalPoints = Math.max(0, parseInt(String(member.points_balance), 10) || 0);
      lastUpdated = member.updated_at ? new Date(member.updated_at).toISOString() : null;
      tier = member.tier ? String(member.tier) : null;
    }

    const policyRows = await this.db.query(
      `SELECT loyalty_redemption_ratio FROM shop_policies WHERE tenant_id = $1`,
      [tenantId]
    );
    const ratio =
      policyRows.length && policyRows[0].loyalty_redemption_ratio != null
        ? parseFloat(String(policyRows[0].loyalty_redemption_ratio)) || 0.01
        : 0.01;
    const pointsValue = Math.round(totalPoints * ratio * 100) / 100;

    return {
      user_id: mobileCustomerId,
      total_points: totalPoints,
      points_value: pointsValue,
      redemption_ratio: ratio,
      last_updated: lastUpdated,
      tier,
    };
  }

  /** Delivered mobile orders that earned loyalty points for this customer. */
  async getLoyaltyHistoryForMobileCustomer(
    tenantId: string,
    mobileCustomerId: string,
    limit: number = 50
  ): Promise<
    Array<{
      order_id: string;
      order_number: string;
      status: string;
      grand_total: number;
      points_earned: number;
      created_at: string;
    }>
  > {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit) || 50), 100);
    const rows = await this.db.query(
      `SELECT o.id, o.order_number, o.status, o.grand_total,
              COALESCE(o.points_earned, 0)::int AS points_earned, o.created_at
       FROM mobile_orders o
       WHERE o.tenant_id = $1 AND o.customer_id = $2 AND COALESCE(o.points_earned, 0) > 0
       ORDER BY o.created_at DESC
       LIMIT $3`,
      [tenantId, mobileCustomerId, safeLimit]
    );
    return rows.map((r: any) => ({
      order_id: String(r.id),
      order_number: String(r.order_number),
      status: String(r.status),
      grand_total: parseFloat(String(r.grand_total)) || 0,
      points_earned: parseInt(String(r.points_earned), 10) || 0,
      created_at:
        r.created_at instanceof Date ? r.created_at.toISOString() : new Date(r.created_at).toISOString(),
    }));
  }

  /**
   * When a mobile order is marked Delivered, award loyalty points (same rule as POS: floor(grandTotal/100)).
   * Idempotent via mobile_orders.points_earned.
   */
  async awardLoyaltyForMobileOrderDelivered(tenantId: string, orderId: string) {
    const orderRows = await this.db.query(
      `SELECT id, customer_id, grand_total, status, converted_from_voice_order_id, loyalty_member_id,
              COALESCE(points_earned, 0)::int AS points_earned
       FROM mobile_orders WHERE id = $1 AND tenant_id = $2`,
      [orderId, tenantId]
    );
    if (!orderRows.length) return { awarded: false as const, reason: 'order_not_found' };
    const o = orderRows[0];
    if (o.status !== 'Delivered') return { awarded: false as const, reason: 'not_delivered' };
    // Linked POS invoices already own the reward. A zero-point visit still records spend.
    if (o.converted_from_voice_order_id) return { awarded: false as const, reason: 'linked_pos_sale' };
    if (o.loyalty_member_id || o.points_earned > 0) return { awarded: false as const, reason: 'already_awarded' };

    const grandTotal = parseFloat(String(o.grand_total));
    if (!Number.isFinite(grandTotal) || grandTotal <= 0) return { awarded: false as const, reason: 'invalid_total' };

    const mcRows = await this.db.query(
      `SELECT phone, name FROM mobile_customers WHERE id = $1 AND tenant_id = $2`,
      [o.customer_id, tenantId]
    );
    if (!mcRows.length || !String(mcRows[0].phone || '').trim()) {
      return { awarded: false as const, reason: 'no_mobile_customer_phone' };
    }

    const memberId = await this.ensureLoyaltyMemberForMobileUser(tenantId, {
      phone: mcRows[0].phone,
      name: mcRows[0].name || 'Customer',
      email: null,
    });
    if (!memberId) return { awarded: false as const, reason: 'no_loyalty_member' };

    const pointsEarned = Math.floor(grandTotal / 100);

    return this.db.transaction(async (client) => {
      const lock = await client.query(
        `SELECT status, converted_from_voice_order_id, loyalty_member_id,
                COALESCE(points_earned, 0)::int AS points_earned FROM mobile_orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [orderId, tenantId]
      );
      if (!lock.length || lock[0].status !== 'Delivered' || lock[0].converted_from_voice_order_id ||
          lock[0].loyalty_member_id || lock[0].points_earned > 0) {
        return { awarded: false as const, reason: 'race_or_duplicate' };
      }

      await client.query(
        `
          UPDATE shop_loyalty_members
          SET points_balance = points_balance + $1,
              lifetime_points = lifetime_points + $1,
              total_spend = total_spend + $2,
              visit_count = visit_count + 1
          WHERE id = $3 AND tenant_id = $4
        `,
        [pointsEarned, grandTotal, memberId, tenantId]
      );

      await client.query(
        `UPDATE mobile_orders SET points_earned = $1, loyalty_member_id = $2, updated_at = NOW() WHERE id = $3 AND tenant_id = $4`,
        [pointsEarned, memberId, orderId, tenantId]
      );

      return { awarded: true as const, pointsEarned, loyaltyMemberId: memberId };
    });
  }

  // --- Policy Methods ---
  async getPolicies(tenantId: string) {
    const res = await this.db.query('SELECT * FROM shop_policies WHERE tenant_id = $1', [tenantId]);
    if (res.length === 0) {
      const defaultRes = await this.db.query('INSERT INTO shop_policies (tenant_id) VALUES ($1) RETURNING *', [tenantId]);
      return defaultRes[0];
    }
    return res[0];
  }

  async updatePolicies(tenantId: string, data: any) {
    const res = await this.db.query(`
      INSERT INTO shop_policies (
        tenant_id, allow_negative_stock, universal_pricing,
        tax_inclusive, default_tax_rate, require_manager_approval,
        loyalty_redemption_ratio, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET
        allow_negative_stock = EXCLUDED.allow_negative_stock,
        universal_pricing = EXCLUDED.universal_pricing,
        -- WP-08-Q6: the sales-tax settings change only through Settings › Accounting (PUT /sales-tax, audited), never here.
        require_manager_approval = EXCLUDED.require_manager_approval,
        loyalty_redemption_ratio = EXCLUDED.loyalty_redemption_ratio,
        updated_at = NOW()
      RETURNING *
    `, [tenantId, data.allowNegativeStock, data.universalPricing, data.taxInclusive,
      data.defaultTaxRate, data.requireManagerApproval, data.loyaltyRedemptionRatio]);
    return res[0];
  }

  // --- Category Methods (WP-20: implemented in services/categories/categoryService.ts) ---
  async getShopCategories(tenantId: string) {
    return getCategoryService().list(tenantId);
  }

  async createShopCategory(tenantId: string, data: { name: string; parentId?: string | null }) {
    return getCategoryService().create(tenantId, data);
  }

  async updateShopCategory(
    tenantId: string,
    categoryId: string,
    data: { name: string; parentId?: string | null; mobileIconUrl?: string | null }
  ) {
    return getCategoryService().update(tenantId, categoryId, data, 'parentId' in data);
  }

  async deleteShopCategory(tenantId: string, categoryId: string) {
    return getCategoryService().remove(tenantId, categoryId);
  }

  // --- Shop brands (for POS SKU + mobile filter) ---
  async getShopBrands(tenantId: string) {
    return this.db.query(
      `SELECT id, name, logo_url, is_active, created_at, updated_at
       FROM shop_brands
       WHERE tenant_id = $1 AND is_active = TRUE
       ORDER BY LOWER(name)`,
      [tenantId]
    );
  }

  async createShopBrand(tenantId: string, data: { name: string }) {
    const name = trimTextField(data.name);
    if (!name) throw new Error('Brand name is required.');
    const existing = await this.db.query(
      `SELECT id FROM shop_brands WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2::text))`,
      [tenantId, name]
    );
    if (existing.length > 0) {
      return existing[0].id as string;
    }
    const ins = await this.db.query(
      `INSERT INTO shop_brands (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tenantId, name]
    );
    return (ins[0] as { id: string }).id;
  }

  async updateShopBrand(tenantId: string, brandId: string, data: { name: string }) {
    const name = trimTextField(data.name);
    if (!name) throw new Error('Brand name is required.');
    const clash = await this.db.query(
      `SELECT id FROM shop_brands
       WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2::text)) AND id <> $3`,
      [tenantId, name, brandId]
    );
    if (clash.length > 0) throw new Error('Another brand with this name already exists.');
    await this.db.query(
      `UPDATE shop_brands SET name = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3`,
      [name, brandId, tenantId]
    );
    // Keep product brand text in sync for display
    await this.db.query(
      `UPDATE shop_products SET brand = $1, updated_at = NOW()
       WHERE tenant_id = $2 AND brand_id = $3`,
      [name, tenantId, brandId]
    );
  }

  async deleteShopBrand(tenantId: string, brandId: string) {
    const res = await this.db.query(
      `DELETE FROM shop_brands WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      [brandId, tenantId]
    );
    if (res.length === 0) throw new Error('Brand not found.');
  }

  // --- Bank Accounts (Chart of Accounts for POS) ---
  // Only returns bank accounts linked to the chart of accounts (user-created in Settings).
  // Unlinked/test accounts are excluded so POS and Collect Payment show only AST-100, AST-101, etc.
  async getBankAccounts(tenantId: string, activeOnly = true, roles?:ReservedFunds) {
    const rows=await this.db.query(`
      SELECT b.id, b.name, b.code, b.account_type, b.currency, b.balance,b.chart_account_id,
             b.is_active, b.created_at, b.updated_at, a.code AS chart_code,
             (${fundingPredicate}) AS available
      FROM shop_bank_accounts b JOIN accounts a ON a.tenant_id=b.tenant_id AND a.id=b.chart_account_id
      WHERE b.tenant_id=$1 ORDER BY b.name,b.id`,[tenantId]);
    return rows.map((r:any)=>({...r,available:r.available && allowedFund(tenantId,r.chart_code,roles)}))
      .filter((r:any)=>!activeOnly||r.available);
  }

  async createBankAccount(tenantId: string, data: { name: string; code?: string; account_type?: string; currency?: string }) {
    // UAT25 MD-02: only real, user-entered accounts; a name is required and the type is Cash, Bank or Wallet.
    const cleanName = String(data?.name ?? '').trim().slice(0, 120);
    if (!cleanName) throw Object.assign(new Error('Enter the account name.'), { statusCode: 400 });
    if (data.account_type && !['Cash', 'Bank', 'Wallet'].includes(data.account_type)) {
      throw Object.assign(new Error('Choose Cash, Bank or Wallet.'), { statusCode: 400 });
    }
    data = { ...data, name: cleanName };
    return this.db.transaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop:payment-account:' || $1))`, [tenantId]);
      // Reject if a bank account with the same name already exists (case-insensitive)
      const existingBank = await client.query(
        `SELECT id FROM shop_bank_accounts WHERE tenant_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2)) LIMIT 1`,
        [tenantId, data.name]
      );
      if (existingBank.length > 0) {
        const err: any = new Error(`A bank or cash account with this name already exists: "${data.name.trim()}"`);
        err.statusCode = 409;
        throw err;
      }

      const accountType = data.account_type || 'Bank';

      // Link to enterprise CoA: 11101–11105 for Cash/Bank; prefer first unused by type
      const cashCodes = [COA.CASH_ON_HAND, COA.PETTY_CASH, COA.MOBILE_WALLET];
      const bankCodes = [COA.MAIN_BANK, COA.SECONDARY_BANK];
      const codesForType = accountType === 'Cash' ? cashCodes : accountType === 'Wallet' ? [COA.MOBILE_WALLET] : bankCodes;
      const linkedIds = await client.query(
        `SELECT chart_account_id FROM shop_bank_accounts WHERE tenant_id = $1 AND chart_account_id IS NOT NULL`,
        [tenantId]
      );
      const linkedSet = new Set((linkedIds || []).map((r: any) => r.chart_account_id));
      const placeholders = codesForType.map((_: string, i: number) => `$${i + 2}`).join(', ');
      const accsByCode = await client.query(
        `SELECT id, code FROM accounts WHERE tenant_id = $1 AND code IN (${placeholders})`,
        [tenantId, ...codesForType]
      );
      let chartAccId: string | null = null;
      for (const a of accsByCode) {
        if (!linkedSet.has(a.id)) {
          chartAccId = a.id;
          break;
        }
      }
      if (!chartAccId && accsByCode.length < codesForType.length) {
        const code = codesForType.find((c: string) => !accsByCode.some((a: any) => a.code === c))!;
        const name = accountType === 'Cash' ? 'Cash on Hand' : accountType === 'Wallet' ? 'Mobile Wallet' : 'Main Bank Account';
        chartAccId = await getAccountingService().getOrCreateAccountByCode(tenantId, code, name, 'Asset', client);
      }
      if (!chartAccId) {
        // Every standard leaf is already linked: give this account its own leaf under Cash & Cash Equivalents
        // (11110-11179), so no two payment accounts share a ledger and none becomes ambiguous.
        const parent = await client.query(`SELECT id FROM accounts WHERE tenant_id=$1 AND code='11100'`, [tenantId]);
        const used = await client.query(`SELECT code FROM accounts WHERE tenant_id=$1 AND code ~ '^111[1-7][0-9]$'`, [tenantId]);
        const taken = new Set(used.map((r: any) => r.code));
        let code = '';
        for (let n = 11110; n <= 11179; n++) if (!taken.has(String(n))) { code = String(n); break; }
        if (!code) throw Object.assign(new Error('No free account code for another payment account. Ask your accountant.'), { statusCode: 409 });
        const made = await client.query(
          `INSERT INTO accounts (tenant_id, name, code, type, normal_balance, level, parent_account_id, is_active, balance)
           VALUES ($1, $2, $3, 'Asset', 'debit', 4, $4, TRUE, 0) RETURNING id`,
          [tenantId, `${data.name} (${code})`, code, parent[0]?.id ?? null]
        );
        chartAccId = made[0].id;
      }
      const [settings] = await client.query(`SELECT currency FROM shop_settings WHERE tenant_id=$1`, [tenantId]);

      const res = await client.query(
        `INSERT INTO shop_bank_accounts (tenant_id, name, code, account_type, currency, chart_account_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [tenantId, data.name, data.code || null, accountType, data.currency || settings?.currency || 'PKR', chartAccId]
      );
      return res[0].id;
    });
  }

  async updateBankAccount(tenantId: string, id: string, data: { name?: string; code?: string; is_active?: boolean }) {
    await this.db.query(
      `UPDATE shop_bank_accounts SET name = COALESCE($1, name), code = COALESCE($2, code),
        is_active = COALESCE($3, is_active), updated_at = NOW()
       WHERE id = $4 AND tenant_id = $5`,
      [data.name, data.code, data.is_active, id, tenantId]
    );
  }

  async deleteBankAccount(tenantId: string, id: string) {
    await this.db.query(
      `UPDATE shop_bank_accounts SET is_active = FALSE, updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
      [id, tenantId]
    );
  }

  // --- Vendors (for Procurement) ---
  async getVendors(tenantId: string) {
    return this.db.query(
      `SELECT id, name, company_name, contact_no, email, address, description, is_active, created_at, updated_at
       FROM shop_vendors WHERE tenant_id = $1 ORDER BY name`,
      [tenantId]
    );
  }

  async createVendor(tenantId: string, data: { name: string; company_name?: string; contact_no?: string; email?: string; address?: string; description?: string }) {
    const res = await this.db.query(
      `INSERT INTO shop_vendors (tenant_id, name, company_name, contact_no, email, address, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, name, company_name, contact_no, email, address, description, is_active, created_at, updated_at`,
      [
        tenantId,
        data.name,
        data.company_name || null,
        data.contact_no || null,
        data.email || null,
        data.address || null,
        data.description || null
      ]
    );
    return res[0];
  }

  async updateVendor(tenantId: string, id: string, data: { name?: string; company_name?: string; contact_no?: string; email?: string; address?: string; description?: string; is_active?: boolean }) {
    await this.db.query(
      `UPDATE shop_vendors SET
        name = COALESCE($1, name), company_name = COALESCE($2, company_name),
        contact_no = COALESCE($3, contact_no), email = COALESCE($4, email),
        address = COALESCE($5, address), description = COALESCE($6, description),
        is_active = COALESCE($7, is_active), updated_at = NOW()
       WHERE id = $8 AND tenant_id = $9`,
      [data.name, data.company_name, data.contact_no, data.email, data.address, data.description, data.is_active, id, tenantId]
    );
  }

  async deleteVendor(tenantId: string, id: string) {
    await this.db.query(
      `UPDATE shop_vendors SET is_active = FALSE, updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
      [id, tenantId]
    );
  }

  // --- User Management ---
  async getUsers(tenantId: string) {
    return this.db.query(
      `SELECT id, username, name, role, email, is_active, login_status, created_at, day_control
       FROM users WHERE tenant_id = $1 ORDER BY name ASC`,
      [tenantId]
    );
  }

  /** Active staff sessions (non-expired user_sessions for active users). */
  async getLoggedInUsers(tenantId: string): Promise<{ id: string; name: string; role: string }[]> {
    return this.db.query<{ id: string; name: string; role: string }>(
      `SELECT u.id, u.name, u.role
       FROM user_sessions s
       INNER JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
       WHERE s.tenant_id = $1
         AND s.expires_at > NOW()
         AND u.is_active = TRUE
       ORDER BY u.name ASC`,
      [tenantId]
    );
  }

  async createUser(tenantId: string, data: any) {
    const userId = `user_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
    const bcrypt = await import('bcryptjs');
    const hashedPassword = await bcrypt.default.hash(data.password, 10);

    await this.db.execute(
      `INSERT INTO users (id, tenant_id, username, name, role, password, email, is_active, day_control)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)`,
      // WP-21: only a cashier can be "allowed to open and close the day"; the owner always can.
      [userId, tenantId, data.username, data.name, data.role, hashedPassword, data.email, data.role === "pos_cashier" && data.day_control === true]
    );
    return userId;
  }

  async updateUser(tenantId: string, userId: string, data: any) {
    let hashedPassword = undefined;
    if (data.password) {
      const bcrypt = await import('bcryptjs');
      hashedPassword = await bcrypt.default.hash(data.password, 10);
    }

    await this.db.execute(
      `UPDATE users
       SET name = COALESCE($1, name),
           role = COALESCE($2, role),
           email = COALESCE($3, email),
           is_active = COALESCE($4, is_active),
           password = COALESCE($5, password),
           day_control = COALESCE($8, day_control),
           updated_at = NOW()
       WHERE id = $6 AND tenant_id = $7`,
      [data.name, data.role, data.email, data.is_active, hashedPassword, userId, tenantId, typeof data.day_control === "boolean" ? data.day_control : null]
    );
  }

  async deleteUser(tenantId: string, userId: string) {
    await this.db.execute(
      `UPDATE users SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [userId, tenantId]
    );
  }

  // --- Tenant Branding ---
  async getTenantBranding(tenantId: string) {
    const res = await this.db.query(
      `SELECT * FROM tenant_branding WHERE tenant_id = $1`,
      [tenantId]
    );
    if (res.length === 0) {
      // Create default branding
      const defaultRes = await this.db.query(
        `INSERT INTO tenant_branding (tenant_id) VALUES ($1) RETURNING *`,
        [tenantId]
      );
      const row = defaultRes[0];
      return this.formatTenantBrandingRow(row);
    }
    const row = res[0];
    return this.formatTenantBrandingRow(row);
  }

  private formatTenantBrandingRow(row: any) {
    return {
      ...row,
      home_promo_slides: parseHomePromoSlides(row.home_promo_slides),
      home_promo_interval_seconds: clampHomePromoIntervalSeconds(row.home_promo_interval_seconds),
    };
  }

  async updateTenantBranding(tenantId: string, data: any, database:Pick<typeof this.db,'query'> = this.db) {
    const existing = await database.query(
      `SELECT home_promo_slides, home_promo_interval_seconds FROM tenant_branding WHERE tenant_id = $1`,
      [tenantId]
    );
    const slidesStored =
      data.home_promo_slides !== undefined
        ? homePromoSlidesToStoredJson(data.home_promo_slides)
        : preserveHomePromoSlidesStored(existing[0]?.home_promo_slides);
    const intervalSec =
      data.home_promo_interval_seconds !== undefined
        ? clampHomePromoIntervalSeconds(data.home_promo_interval_seconds)
        : clampHomePromoIntervalSeconds(existing[0]?.home_promo_interval_seconds);

    const res = await database.query(
      `INSERT INTO tenant_branding (
        tenant_id, logo_url, logo_dark_url, primary_color, secondary_color,
        accent_color, font_family, theme_mode, address, lat, lng,
        home_promo_slides, home_promo_interval_seconds, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET
        logo_url = EXCLUDED.logo_url,
        logo_dark_url = EXCLUDED.logo_dark_url,
        primary_color = EXCLUDED.primary_color,
        secondary_color = EXCLUDED.secondary_color,
        accent_color = EXCLUDED.accent_color,
        font_family = EXCLUDED.font_family,
        theme_mode = EXCLUDED.theme_mode,
        address = EXCLUDED.address,
        lat = EXCLUDED.lat,
        lng = EXCLUDED.lng,
        home_promo_slides = EXCLUDED.home_promo_slides,
        home_promo_interval_seconds = EXCLUDED.home_promo_interval_seconds,
        updated_at = NOW()
      RETURNING *`,
      [
        tenantId, data.logo_url, data.logo_dark_url, data.primary_color,
        data.secondary_color, data.accent_color, data.font_family, data.theme_mode,
        data.address, data.lat, data.lng, slidesStored, intervalSec
      ]
    );
    const row = res[0];
    return this.formatTenantBrandingRow(row);
  }

  // --- POS Settings ---
  async getPosSettings(tenantId: string) {
    const res = await this.db.query(
      `SELECT * FROM pos_settings WHERE tenant_id = $1`,
      [tenantId]
    );
    if (res.length === 0) {
      const defaultRes = await this.db.query(
        `INSERT INTO pos_settings (tenant_id) VALUES ($1) RETURNING *`,
        [tenantId]
      );
      return defaultRes[0];
    }
    return res[0];
  }

  async updatePosSettings(tenantId: string, data: any) {
    const archiveDays = (() => {
      if (data.archive_history_days === undefined) return 30;
      const n = parseInt(String(data.archive_history_days), 10);
      if (!Number.isFinite(n)) return 30;
      return Math.min(3650, Math.max(1, n));
    })();
    const res = await this.db.query(
      `INSERT INTO pos_settings (tenant_id, auto_print_receipt, default_printer_name, receipt_copies, auto_logout_minutes, archive_history_days, quick_pin_enabled, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, FALSE), NOW())
       ON CONFLICT (tenant_id) DO UPDATE SET
         auto_print_receipt = EXCLUDED.auto_print_receipt,
         default_printer_name = EXCLUDED.default_printer_name,
         receipt_copies = EXCLUDED.receipt_copies,
         auto_logout_minutes = EXCLUDED.auto_logout_minutes,
         archive_history_days = EXCLUDED.archive_history_days,
         quick_pin_enabled = COALESCE($7, pos_settings.quick_pin_enabled),
         updated_at = NOW()
       RETURNING *`,
      [
        tenantId,
        data.auto_print_receipt !== undefined ? data.auto_print_receipt : true,
        data.default_printer_name || null,
        data.receipt_copies !== undefined ? data.receipt_copies : 1,
        data.auto_logout_minutes !== undefined ? parseInt(data.auto_logout_minutes, 10) || 0 : 0,
        archiveDays,
        // WP-08 Quick PIN switch (owner): kept when the form does not send it.
        typeof data.quick_pin_enabled === 'boolean' ? data.quick_pin_enabled : null
      ]
    );
    return res[0];
  }

  // --- Receipt Settings (pos_receipt_settings) ---
  async getReceiptSettings(tenantId: string) {
    const res = await this.db.query(
      'SELECT * FROM pos_receipt_settings WHERE tenant_id = $1',
      [tenantId]
    );
    if (res.length === 0) {
      const defaultRes = await this.db.query(
        `INSERT INTO pos_receipt_settings (tenant_id) VALUES ($1) RETURNING *`,
        [tenantId]
      );
      return defaultRes[0];
    }
    return res[0];
  }

  async updateReceiptSettings(tenantId: string, data: any) {
    const showLogo = data.show_logo !== undefined ? data.show_logo : false;
    const showBarcode = data.show_barcode !== undefined ? data.show_barcode : true;
    const barcodeType = (data.barcode_type && ['CODE128', 'CODE39', 'EAN13'].includes(data.barcode_type)) ? data.barcode_type : 'CODE128';
    const barcodePosition = (data.barcode_position && ['header', 'footer'].includes(data.barcode_position)) ? data.barcode_position : 'footer';
    const barcodeSize = (data.barcode_size && ['small', 'medium', 'large'].includes(data.barcode_size)) ? data.barcode_size : 'medium';
    const receiptWidth = (data.receipt_width && ['58mm', '80mm'].includes(data.receipt_width)) ? data.receipt_width : '80mm';
    const showTaxBreakdown = data.show_tax_breakdown !== undefined ? data.show_tax_breakdown : false;
    const showCashierName = data.show_cashier_name !== undefined ? data.show_cashier_name : true;
    const showShiftNumber = data.show_shift_number !== undefined ? data.show_shift_number : true;
    const footerMessage = data.footer_message ?? null;
    const shopName = data.shop_name ?? null;
    const shopAddress = data.shop_address ?? null;
    const shopPhone = data.shop_phone ?? null;
    const taxId = data.tax_id ?? null;
    const logoUrl = data.logo_url ?? null;
    const showMobileUrlQr = data.show_mobile_url_qr !== undefined ? data.show_mobile_url_qr : false;
    const clampMm = (v: unknown, def: number) => {
      const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
      if (!Number.isFinite(n)) return def;
      return Math.min(25, Math.max(0, n));
    };
    const marginTop = clampMm(data.margin_top_mm, 2);
    const marginBottom = clampMm(data.margin_bottom_mm, 2);
    const marginLeft = clampMm(data.margin_left_mm, 2);
    const marginRight = clampMm(data.margin_right_mm, 4);
    const allowedPrintFonts = new Set(['roboto_mono', 'courier_new', 'roboto', 'inter']);
    const printFontFamily = data.print_font_family && allowedPrintFonts.has(String(data.print_font_family))
      ? String(data.print_font_family)
      : 'roboto_mono';
    const clampPrintSize = (v: unknown) => {
      const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
      if (!Number.isFinite(n)) return 12;
      return Math.min(18, Math.max(10, Math.round(n)));
    };
    const printFontSize = clampPrintSize(data.print_font_size);
    const printFontWeight = (data.print_font_weight && ['normal', 'medium', 'bold'].includes(String(data.print_font_weight)))
      ? String(data.print_font_weight)
      : 'normal';
    const clampSpacing = (v: unknown) => {
      const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
      if (!Number.isFinite(n)) return 1.2;
      return Math.min(2, Math.max(1, Math.round(n * 100) / 100));
    };
    const printLineSpacing = clampSpacing(data.print_line_spacing);
    const res = await this.db.query(
      `INSERT INTO pos_receipt_settings (
        tenant_id, show_logo, show_barcode, barcode_type, barcode_position, barcode_size,
        receipt_width, show_tax_breakdown, show_cashier_name, show_shift_number,
        footer_message, shop_name, shop_address, shop_phone, tax_id, logo_url, show_mobile_url_qr,
        margin_top_mm, margin_bottom_mm, margin_left_mm, margin_right_mm,
        print_font_family, print_font_size, print_font_weight, print_line_spacing, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET
        show_logo = EXCLUDED.show_logo,
        show_barcode = EXCLUDED.show_barcode,
        barcode_type = EXCLUDED.barcode_type,
        barcode_position = EXCLUDED.barcode_position,
        barcode_size = EXCLUDED.barcode_size,
        receipt_width = EXCLUDED.receipt_width,
        show_tax_breakdown = EXCLUDED.show_tax_breakdown,
        show_cashier_name = EXCLUDED.show_cashier_name,
        show_shift_number = EXCLUDED.show_shift_number,
        footer_message = EXCLUDED.footer_message,
        shop_name = EXCLUDED.shop_name,
        shop_address = EXCLUDED.shop_address,
        shop_phone = EXCLUDED.shop_phone,
        tax_id = EXCLUDED.tax_id,
        logo_url = EXCLUDED.logo_url,
        show_mobile_url_qr = EXCLUDED.show_mobile_url_qr,
        margin_top_mm = EXCLUDED.margin_top_mm,
        margin_bottom_mm = EXCLUDED.margin_bottom_mm,
        margin_left_mm = EXCLUDED.margin_left_mm,
        margin_right_mm = EXCLUDED.margin_right_mm,
        print_font_family = EXCLUDED.print_font_family,
        print_font_size = EXCLUDED.print_font_size,
        print_font_weight = EXCLUDED.print_font_weight,
        print_line_spacing = EXCLUDED.print_line_spacing,
        updated_at = NOW()
      RETURNING *`,
      [
        tenantId,
        showLogo,
        showBarcode,
        barcodeType,
        barcodePosition,
        barcodeSize,
        receiptWidth,
        showTaxBreakdown,
        showCashierName,
        showShiftNumber,
        footerMessage,
        shopName,
        shopAddress,
        shopPhone,
        taxId,
        logoUrl,
        showMobileUrlQr,
        marginTop,
        marginBottom,
        marginLeft,
        marginRight,
        printFontFamily,
        printFontSize,
        printFontWeight,
        printLineSpacing,
      ]
    );
    return res[0];
  }

  /** Increment reprint_count for a sale (tenant-scoped). Returns updated sale. */
  async incrementReprintCount(tenantId: string, saleId: string) {
    await this.db.query(
      `UPDATE shop_sales SET reprint_count = COALESCE(reprint_count, 0) + 1, updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
      [saleId, tenantId]
    );
    const rows = await this.db.query(
      `SELECT id, sale_number as "saleNumber", reprint_count as "reprintCount" FROM shop_sales WHERE id = $1 AND tenant_id = $2`,
      [saleId, tenantId]
    );
    return rows[0] || null;
  }

  /** Record printed_at for a sale (optional). */
  async markSalePrinted(tenantId: string, saleId: string) {
    await this.db.query(
      `UPDATE shop_sales SET printed_at = NOW(), updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
      [saleId, tenantId]
    );
  }

  /** Get sale by ID (for barcode lookup / detail). */
  async getSaleById(tenantId: string, saleId: string) {
    const rows = await this.db.query(
      `SELECT s.id, s.tenant_id as "tenantId", s.branch_id as "branchId", s.terminal_id as "terminalId",
        s.user_id as "userId", s.customer_id as "customerId", s.sale_number as "saleNumber",
        s.subtotal, s.tax_total as "taxTotal", s.discount_total as "discountTotal", s.grand_total as "grandTotal",
        s.total_paid as "totalPaid", s.change_due as "changeDue", s.payment_method as "paymentMethod",
        s.payment_details as "paymentDetails", s.status, s.created_at as "createdAt",
        s.barcode_value as "barcodeValue", s.reprint_count as "reprintCount", s.printed_at as "printedAt",
        c.name as "customerName", b.name as "branchName", u.name as "cashierName", COALESCE(cs.id, s.shift_id) as "shiftId",
        (SELECT json_agg(json_build_object('productId', si.product_id, 'name', COALESCE(p.name, 'Unknown'), 'quantity', si.quantity, 'unitPrice', si.unit_price, 'taxAmount', si.tax_amount, 'discountAmount', si.discount_amount, 'subtotal', si.subtotal, 'unitCostAtSale', si.unit_cost_at_sale))
         FROM shop_sale_items si LEFT JOIN shop_products p ON si.product_id = p.id AND p.tenant_id = $1 WHERE si.sale_id = s.id AND si.tenant_id = $1) as items
       FROM shop_sales s
       LEFT JOIN contacts c ON s.customer_id = c.id AND c.tenant_id = $1
       LEFT JOIN shop_branches b ON s.branch_id = b.id AND b.tenant_id = $1
       LEFT JOIN users u ON s.user_id = u.id AND u.tenant_id = $1
       LEFT JOIN cashier_shifts cs ON s.shift_id = cs.id AND cs.tenant_id = $1
       WHERE s.id = $2 AND s.tenant_id = $1`,
      [tenantId, saleId]
    );
    return rows[0] || null;
  }

  /** Find POS sale by invoice/sale number (for barcode SALE|tenant|invoice lookup). */
  async getSaleByInvoiceNumber(tenantId: string, saleNumber: string) {
    const rows = await this.db.query(
      `SELECT id FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2 LIMIT 1`,
      [tenantId, saleNumber]
    );
    if (rows.length === 0) return null;
    return this.getSaleById(tenantId, rows[0].id);
  }

  /** Log a print attempt (optional traceability). */
  async logPrint(tenantId: string, data: { saleId: string; printedBy?: string; printerName?: string; success: boolean; errorMessage?: string }) {
    try {
      await this.db.query(
        `INSERT INTO print_logs (sale_id, printed_by, printer_name, success, error_message) VALUES ($1, $2, $3, $4, $5)`,
        [data.saleId, data.printedBy || null, data.printerName || null, data.success, data.errorMessage || null]
      );
    } catch (_) {
      // non-blocking
    }
  }

  private static readonly SETTINGS_LOCK_TTL_MS = 90_000;
  private static readonly LEGACY_LOCK_MAX_HOLD_MS = 30 * 60_000;

  /** Remove stale settings edit locks (call before acquire/heartbeat). */
  async purgeExpiredSettingsEditLocks(tenantId: string) {
    await this.db.execute(
      `DELETE FROM settings_edit_locks WHERE tenant_id = $1 AND expires_at < NOW()`,
      [tenantId]
    );
  }

  async getSettingsEditLock(tenantId: string) {
    await this.purgeExpiredSettingsEditLocks(tenantId);
    const rows = await this.db.query(
      `SELECT tenant_id, user_id, user_name, acquired_at, expires_at
       FROM settings_edit_locks WHERE tenant_id = $1`,
      [tenantId]
    );
    if (!rows.length) return { locked: false as const };
    const r = rows[0] as any;
    return {
      locked: true as const,
      lockedBy: { userId: r.user_id, userName: r.user_name || 'Another user' },
      expiresAt: r.expires_at,
    };
  }

  /**
   * Try to take or extend the settings edit lock for this user.
   * Returns { acquired: false, lockedBy } if another user holds a non-expired lock.
   */
  async acquireSettingsEditLock(tenantId: string, userId: string, userName: string | null) {
    await this.purgeExpiredSettingsEditLocks(tenantId);
    const expiresAt = new Date(Date.now() + ShopService.SETTINGS_LOCK_TTL_MS);
    const rows = await this.db.query(
      `SELECT user_id, user_name, acquired_at FROM settings_edit_locks WHERE tenant_id = $1`,
      [tenantId]
    );
    // WP-10: an older client left open on Settings heartbeats forever. After LEGACY_LOCK_MAX_HOLD_MS
    // another owner may take the legacy lock over, so nobody is blocked indefinitely.
    const stale = rows.length && Date.now() - new Date((rows[0] as any).acquired_at).getTime() > ShopService.LEGACY_LOCK_MAX_HOLD_MS;
    if (stale && (rows[0] as any).user_id !== userId) {
      await this.db.execute(`DELETE FROM settings_edit_locks WHERE tenant_id = $1`, [tenantId]);
      rows.length = 0;
    }
    if (!rows.length) {
      await this.db.execute(
        `INSERT INTO settings_edit_locks (tenant_id, user_id, user_name, acquired_at, expires_at)
         VALUES ($1, $2, $3, NOW(), $4)`,
        [tenantId, userId, userName || null, expiresAt]
      );
      await notifyDailyReportUpdated(tenantId, 'settings_edit_lock_changed');
      return { acquired: true as const, expiresAt: expiresAt.toISOString() };
    }
    const row = rows[0] as any;
    if (row.user_id === userId) {
      await this.db.execute(
        `UPDATE settings_edit_locks SET expires_at = $1, user_name = COALESCE($2, user_name) WHERE tenant_id = $3`,
        [expiresAt, userName || null, tenantId]
      );
      return { acquired: true as const, expiresAt: expiresAt.toISOString() };
    }
    return {
      acquired: false as const,
      lockedBy: { userId: row.user_id, userName: row.user_name || 'Another user' },
    };
  }

  async heartbeatSettingsEditLock(tenantId: string, userId: string) {
    await this.purgeExpiredSettingsEditLocks(tenantId);
    const expiresAt = new Date(Date.now() + ShopService.SETTINGS_LOCK_TTL_MS);
    const res = await this.db.query(
      `UPDATE settings_edit_locks SET expires_at = $1 WHERE tenant_id = $2 AND user_id = $3 RETURNING tenant_id`,
      [expiresAt, tenantId, userId]
    );
    if (!res.length) {
      return { ok: false as const, reason: 'no_lock' as const };
    }
    return { ok: true as const, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Full snapshot for offline-first clients (POS / mobile) after login or when rebuilding local DB.
   */
  async getSyncBootstrap(tenantId: string) {
    const serverTime = new Date().toISOString();
    const [
      warehouses,
      branches,
      terminals,
      categories,
      brands,
      contacts,
      policies,
      posSettings,
      receiptSettings,
      loyaltyMembers,
    ] = await Promise.all([
      this.getWarehouses(tenantId),
      this.getBranches(tenantId),
      this.getTerminals(tenantId),
      this.getShopCategories(tenantId),
      this.getShopBrands(tenantId),
      this.db.query(
        `SELECT * FROM contacts WHERE tenant_id = $1 ORDER BY updated_at DESC LIMIT 5000`,
        [tenantId]
      ),
      this.db.query(`SELECT * FROM shop_policies WHERE tenant_id = $1 LIMIT 1`, [tenantId]),
      this.getPosSettings(tenantId),
      this.getReceiptSettings(tenantId),
      this.getLoyaltyMembers(tenantId, { skipEnrollmentBackfill: true }),
    ]);

    const skuPack = await this.listInventorySkus(tenantId, {
      page: 1,
      limit: 10000,
      skipCache: true,
      forPos: true,
    });

    return {
      serverTime,
      warehouses,
      branches,
      terminals,
      categories,
      brands,
      contacts,
      shop_policies: policies[0] ?? null,
      pos_settings: posSettings,
      receipt_settings: receiptSettings,
      loyalty_members: loyaltyMembers,
      skus: skuPack,
    };
  }

  /** Incremental sync: changed rows since `since` ISO timestamp plus joined SKU rows for touched products/inventory. */
  async getSyncChanges(
    tenantId: string,
    sinceRaw: string | undefined,
    options: { forPos?: boolean } = {}
  ) {
    const since =
      sinceRaw && !Number.isNaN(Date.parse(sinceRaw))
        ? sinceRaw
        : new Date(0).toISOString();
    const serverTime = new Date().toISOString();
    const forPos = options.forPos === true;

    /** POS client only consumes skus_delta + mirror stores — skip duplicate product/inventory row arrays. */
    const [
      products,
      inventory,
      categories,
      brands,
      contacts,
      warehouses,
      branches,
      terminals,
      policies,
      posSettingsRows,
    ] = await Promise.all([
      forPos
        ? Promise.resolve([])
        : this.db.query(`SELECT * FROM shop_products WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      forPos
        ? Promise.resolve([])
        : this.db.query(`SELECT * FROM shop_inventory WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM categories WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM shop_brands WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM contacts WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM shop_warehouses WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM shop_branches WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM shop_terminals WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM shop_policies WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
      this.db.query(`SELECT * FROM pos_settings WHERE tenant_id = $1 AND updated_at > $2`, [tenantId, since]),
    ]);

    const skuDelta = await this.listInventorySkus(tenantId, {
      page: 1,
      limit: 10000,
      skipCache: true,
      updatedSince: since,
      forPos,
    });

    return {
      sinceRequested: sinceRaw ?? null,
      sinceEffective: since,
      serverTime,
      products,
      inventory,
      categories,
      brands,
      contacts,
      warehouses,
      branches,
      terminals,
      shop_policies: policies,
      pos_settings: posSettingsRows,
      skus_delta: skuDelta,
    };
  }

  async releaseSettingsEditLock(tenantId: string, userId: string) {
    await this.db.execute(
      `DELETE FROM settings_edit_locks WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, userId]
    );
    await notifyDailyReportUpdated(tenantId, 'settings_edit_lock_changed');
  }

  /**
   * Aggregated dashboard KPIs + alert rows in one round-trip (replaces loading full product/sales/inventory lists on the client).
   */
  async getDashboardOverview(tenantId: string) {
    const hit = getCachedOverview<Awaited<ReturnType<typeof this._computeDashboardOverview>>>(tenantId);
    if (hit) return hit;
    const startedAt = overviewVersion(tenantId); // a change while this runs must not be cached as current
    const result = await this._computeDashboardOverview(tenantId);
    storeOverview(tenantId, result, startedAt);
    return result;
  }

  /**
   * Dashboard "activity today" (1.2.14): how many sales the shop made on its current business day and how many DIFFERENT identified customers they were
   * made to. Never cached: it is a single indexed count and the Dashboard shows it the moment a sale or a return lands.
   *
   *  - the day is the shop's own calendar day (tenant timezone, Asia/Karachi by default), as instants: not the PC's zone, not the UTC date
   *  - a sale counts when it is COMPLETED (or has since been fully refunded: the sale still happened; the return is its own document and is
   *    never counted as a new sale). Voided sales (status Void), the originals a correction reversed and the mirror rows (correction_status
   *    set) are not sales of the day
   *  - unique customers = COUNT(DISTINCT customer_id) over those sales. A walk-in sale has no customer_id: it is a sale, not a customer
   */
  async getDailyActivity(tenantId: string, branchId: string | null = null) {
    const tz = await resolveTenantTimezone(tenantId);
    const today = await tenantTodayYmd(tenantId);
    const yesterday = addDaysYmd(today, -1);
    const [t, y] = await Promise.all([calendarDayBoundsForTenant(tenantId, today), calendarDayBoundsForTenant(tenantId, yesterday)]);
    const sql = `
      SELECT COUNT(*)::int AS sales,
             COUNT(DISTINCT customer_id)::int AS customers,
             COUNT(*) FILTER (WHERE customer_id IS NULL)::int AS anonymous
      FROM shop_sales
      WHERE tenant_id = $1
        AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
        AND status IN ('Completed', 'Refunded')
        AND correction_status IS NULL
        AND ($4::text IS NULL OR branch_id::text = $4::text)`;
    const [a, b] = await Promise.all([
      this.db.query(sql, [tenantId, t.start, t.end, branchId]),
      this.db.query(sql, [tenantId, y.start, y.end, branchId]),
    ]);
    return {
      date: today,
      timezone: tz,
      salesToday: Number(a[0]?.sales) || 0,
      uniqueCustomersToday: Number(a[0]?.customers) || 0,
      anonymousSalesToday: Number(a[0]?.anonymous) || 0,
      salesYesterday: Number(b[0]?.sales) || 0,
      uniqueCustomersYesterday: Number(b[0]?.customers) || 0,
    };
  }

  /** Bust the dashboard overview cache for a tenant (every committed change does this through notifyDailyReportUpdated). */
  invalidateDashboardOverviewCache(tenantId: string) {
    invalidateDashboardOverview(tenantId);
  }

  private async _computeDashboardOverview(tenantId: string) {
    // "Today" is the shop's own day, as instants (WP-17b); CURRENT_DATE would be the database session's day.
    const today = await calendarDayBoundsForTenant(tenantId, await tenantTodayYmd(tenantId));
    const [statsRows, lowStockRows, pendingRows] = await Promise.all([
      this.db.query(
        `
        WITH sales_union AS (
          SELECT grand_total, created_at, (correction_status = 'reversal') AS is_mirror FROM shop_sales WHERE tenant_id = $1
          UNION ALL
          SELECT grand_total, created_at, FALSE AS is_mirror FROM mobile_orders
            WHERE tenant_id = $1 AND status = 'Delivered'
        )
        SELECT
          (SELECT COUNT(*)::int FROM shop_products
            WHERE tenant_id = $1 AND COALESCE(is_active, TRUE) = TRUE) AS "totalProducts",
          (SELECT COUNT(*)::int FROM sales_union WHERE is_mirror IS NOT TRUE) AS "totalSales",
          (SELECT COALESCE(SUM(grand_total::numeric), 0)::float8 FROM sales_union WHERE is_mirror) AS "mirrorRevenue",
          (SELECT COALESCE(SUM(total_return_amount::numeric), 0)::float8
            FROM shop_sales_returns WHERE tenant_id = $1 AND correction_status = 'reversal') AS "mirrorReturns",
          (SELECT COALESCE(SUM(grand_total::numeric), 0)::float8 FROM sales_union) AS "totalRevenue",
          (SELECT COALESCE(SUM(total_return_amount::numeric), 0)::float8
            FROM shop_sales_returns WHERE tenant_id = $1) AS "totalReturns",
          (SELECT COUNT(*)::int FROM shop_loyalty_members WHERE tenant_id = $1) AS "totalCustomers",
          (SELECT COUNT(*)::int FROM shop_inventory i
            WHERE i.tenant_id = $1
              AND COALESCE(i.quantity_on_hand, 0) > 0
              AND COALESCE(i.quantity_on_hand, 0) <= 10) AS "lowStockItems",
          (SELECT COUNT(*)::int FROM shop_inventory i
            WHERE i.tenant_id = $1 AND COALESCE(i.quantity_on_hand, 0) <= 0) AS "outOfStockItems",
          (SELECT COUNT(*)::int FROM shop_branches WHERE tenant_id = $1) AS "branchesCount",
          (SELECT COUNT(*)::int FROM shop_terminals WHERE tenant_id = $1) AS "terminalsCount",
          (SELECT COUNT(*)::int FROM categories
            WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL) AS "categoriesCount",
          (SELECT COUNT(*)::int FROM shop_vendors WHERE tenant_id = $1) AS "vendorsCount",
          (SELECT COUNT(*)::int FROM sales_union WHERE created_at >= $2::timestamptz AND created_at < $3::timestamptz AND is_mirror IS NOT TRUE) AS "todaySalesCount",
          (SELECT COALESCE(SUM(grand_total::numeric), 0)::float8 FROM sales_union
            WHERE created_at >= $2::timestamptz AND created_at < $3::timestamptz) AS "todayRevenue",
          (SELECT COUNT(*)::int FROM mobile_orders
            WHERE tenant_id = $1 AND LOWER(COALESCE(status, '')) = 'pending') AS "mobileOrdersPending"
        `,
        [tenantId, today.start, today.end]
      ),
      this.db.query(
        `
        SELECT
          COALESCE(p.name, p.sku, 'Item') AS name,
          i.quantity_on_hand AS qty
        FROM shop_inventory i
        JOIN shop_products p ON p.id = i.product_id AND p.tenant_id = $1
        WHERE i.tenant_id = $1
          AND COALESCE(i.quantity_on_hand, 0) > 0
          AND COALESCE(i.quantity_on_hand, 0) <= 10
        ORDER BY i.quantity_on_hand ASC
        LIMIT 6
        `,
        [tenantId]
      ),
      this.db.query(
        `
        SELECT o.id, o.order_number AS "orderNumber", COALESCE(mc.name, '—') AS customer
        FROM mobile_orders o
        LEFT JOIN mobile_customers mc ON mc.id = o.customer_id AND mc.tenant_id = $1
        WHERE o.tenant_id = $1 AND LOWER(COALESCE(o.status, '')) = 'pending'
        ORDER BY o.created_at DESC
        LIMIT 6
        `,
        [tenantId]
      ),
    ]);

    const row = statsRows[0] || {};
    const totalRevenue = Number(row.totalRevenue) || 0;
    const totalReturns = Number(row.totalReturns) || 0;
    const totalSales = Number(row.totalSales) || 0;
    // WP-17b: today's figure without corrections; with them, their effect is added unclamped.
    const netRevenue = netWithCorrections(totalRevenue, totalReturns, {
      salesValue: Number(row.mirrorRevenue) || 0,
      returnsValue: Number(row.mirrorReturns) || 0,
    });

    return {
      stats: {
        totalProducts: Number(row.totalProducts) || 0,
        totalSales,
        totalRevenue,
        totalReturns,
        netRevenue,
        totalCustomers: Number(row.totalCustomers) || 0,
        lowStockItems: Number(row.lowStockItems) || 0,
        outOfStockItems: Number(row.outOfStockItems) || 0,
        branchesCount: Number(row.branchesCount) || 0,
        terminalsCount: Number(row.terminalsCount) || 0,
        categoriesCount: Number(row.categoriesCount) || 0,
        vendorsCount: Number(row.vendorsCount) || 0,
        todaySalesCount: Number(row.todaySalesCount) || 0,
        todayRevenue: Number(row.todayRevenue) || 0,
        avgOrderValue: totalSales > 0 ? totalRevenue / totalSales : 0,
        mobileOrdersPending: Number(row.mobileOrdersPending) || 0,
      },
      lowStockRows: lowStockRows.map((r: { name: string; qty: string | number }) => {
        const q = parseFloat(String(r.qty)) || 0;
        return {
          name: String(r.name),
          qty: q % 1 === 0 ? String(q) : q.toFixed(1),
        };
      }),
      pendingOrders: pendingRows.map((r: { id: string; orderNumber: string; customer: string }) => ({
        id: String(r.id),
        orderNumber: String(r.orderNumber ?? '—'),
        customer: String(r.customer ?? '—'),
      })),
    };
  }
}

let shopServiceInstance: ShopService | null = null;
export function getShopService(): ShopService {
  if (!shopServiceInstance) {
    shopServiceInstance = new ShopService();
  }
  return shopServiceInstance;
}
