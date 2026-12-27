/**
 * MyShop migration package — POSTING (Standalone only). One database transaction writes, for the SKUs in the package:
 *   SKU masters (new SKUs; an existing SKU's master only when the owner chose "update") -> stores -> Opening Stock movements
 *   -> stock counters (same statement block as the movement) -> batch layers (real, or one synthetic batch per SKU and store)
 *   -> one accounting entry (Dr Merchandise Inventory / Cr Opening Balance Equity, the reported value rounded once).
 * It then reads everything back and compares it with the package (migrationReconcile): ANY difference rolls the whole transaction back.
 * Before the transaction: the whole package is validated again, the owner's decisions are checked, a backup (database + pictures) is made,
 * and the pictures are copied into this PC's own folder under names that belong to this package; if the transaction fails those files are removed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getDatabaseService } from '../databaseService.js';
import { COA } from '../../constants/accountCodes.js';
import { fmt, mul, sumWide, roundWideTo2 } from './decimal.js';
import { analyse, buildPlan, DecisionsRequired, type Decisions } from './migrationAnalysis.js';
import { destBatchNo, reconcile, type ReconciliationReport } from './migrationReconcile.js';
import { MigrationRefused, assertStandalone, getMigrationService } from './migrationService.js';
import { OPENING_STOCK_TYPE, sha256, type PkgSku } from './packageFormat.js';
import { removeStaged } from './migrationStaging.js';

export interface PostActor { id: string; name?: string }
export interface PostDeps {
  /** Default: the backup service ('pre-migration', database + pictures). Tests may replace it. */
  backup?: () => Promise<{ filename: string }>;
  uploadsRoot?: string;
}

const lc = (s: string) => s.trim().toLowerCase();
const ROLE = 'admin';

export async function postPackage(tenantId: string, actor: PostActor, input: { stagingId: string; decisions?: Decisions }, deps: PostDeps = {}) {
  assertStandalone();
  const db = getDatabaseService();
  const svc = getMigrationService();
  const uploadsRoot = path.resolve(deps.uploadsRoot ?? path.resolve(process.cwd(), 'uploads'));
  const decisions = input.decisions ?? {};
  const buf = svc.load(tenantId, input.stagingId);
  const parsed = svc.parse(buf);
  const packageId = parsed.manifest.packageId;
  const pkg8 = packageId.slice(0, 8);
  const attempt = async (outcome: string, message: string, backup: string | null = null) => {
    await db.query(
      `INSERT INTO migration_package_attempts (tenant_id, package_id, actor, outcome, message, backup_filename) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, packageId, actor.id, outcome, message.slice(0, 1000), backup]
    ).catch(() => undefined);
  };

  // 1. everything is checked again here (the preview is advice; the server never trusts it)
  const ctx = await analyse(tenantId, parsed);
  if (ctx.analysis.duplicate.samePackage) {
    await attempt('refused', 'package already posted');
    throw new MigrationRefused('PACKAGE_ALREADY_POSTED', `This package (${packageId}) was already posted on ${ctx.analysis.duplicate.samePackage.postedAt.slice(0, 19).replace('T', ' ')}. A package can never be posted twice; nothing was changed.`, 409);
  }
  let plan;
  try {
    plan = buildPlan(ctx, decisions);
  } catch (e) {
    if (e instanceof DecisionsRequired) {
      await attempt('refused', `${e.code}: ${e.message}`);
      throw new MigrationRefused(e.code, e.message, 409, { items: e.items });
    }
    throw e;
  }

  // 2. the backup: database AND product pictures. No backup, no posting.
  let backup: string;
  try {
    const run = deps.backup ?? (async () => (await import('../backupService.js')).getBackupService().createBackup('pre-migration'));
    backup = (await run()).filename;
  } catch (err: any) {
    await attempt('refused', `backup failed: ${err?.message}`);
    throw new MigrationRefused('BACKUP_FAILED', `A backup could not be made before posting, so nothing was changed: ${err?.message || 'backup failed'}.`, 409);
  }

  // 3. which SKUs are written, and their pictures (copied now, removed again if the transaction does not commit)
  const existing = ctx.existingByKey;
  const writeSku = (s: PkgSku) => !existing.has(lc(s.sku)) || plan.masterUpdate.has(lc(s.sku));
  const writtenFiles: string[] = [];
  const imageFile = new Map<string, { file: string; sha256: string; url: string }>();
  const picDir = path.join(uploadsRoot, 'product');
  // every attempt names its own files: a failed or refused attempt removes only what IT wrote (never a file of an earlier or a concurrent posting)
  const attemptToken = randomBytes(4).toString('hex');
  try {
    for (const s of parsed.skus) {
      const im = ctx.imageBySku.get(lc(s.sku));
      if (!im || !im.verified || !writeSku(s)) continue;
      fs.mkdirSync(picDir, { recursive: true });
      const data = parsed.files.get(String(im.file))!;
      const name = `migration-${pkg8}-${attemptToken}-${sha256(lc(s.sku)).slice(0, 12)}.${im.ext}`;
      const full = path.join(picDir, name);
      fs.writeFileSync(full, data);
      writtenFiles.push(full);
      if (sha256(fs.readFileSync(full)) !== im.sha256) throw new Error(`the picture of ${s.sku} could not be written correctly`);
      imageFile.set(lc(s.sku), { file: name, sha256: im.sha256!, url: `/uploads/product/${name}` });
    }
  } catch (err: any) {
    for (const f of writtenFiles) fs.rmSync(f, { force: true });
    await attempt('failed', `pictures: ${err?.message}`, backup);
    throw new MigrationRefused('IMAGES_NOT_WRITTEN', `The product pictures could not be copied to this PC, so nothing was changed: ${err?.message}`, 500, { backup });
  }

  // 4. the transaction
  const { getShopService, invalidateInventorySkuListCache } = await import('../shopService.js');
  const { getAccountingService } = await import('../accountingService.js');
  const shop = getShopService();
  const accounting = getAccountingService();
  const mastersChecked = new Set<string>();
  const counts = { skusCreated: 0, skusUpdated: 0, skusKept: 0, storesCreated: 0, categoriesCreated: 0, movements: 0, batches: 0, pictures: imageFile.size };
  let inTxReport: ReconciliationReport | null = null;
  try {
    await db.transaction(async (client: any) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`migration-package:${tenantId}`]);
      try {
        await client.query(
          `INSERT INTO migration_packages (tenant_id, package_id, content_hash, format_version, source_shop, source_edition, exported_at, posted_by, backup_filename, decisions)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
          [tenantId, packageId, parsed.manifest.contentHash, parsed.manifest.version, parsed.manifest.source?.shopName ?? null, parsed.manifest.source?.edition ?? null,
            parsed.manifest.createdAt, actor.id, backup, JSON.stringify(decisions)]
        );
      } catch (e: any) {
        if (e?.code === '23505') throw new MigrationRefused('PACKAGE_ALREADY_POSTED', `This package (${packageId}) was posted a moment ago by another request. Nothing was changed.`, 409);
        throw e;
      }
      const item = (kind: string, key: string, destId: string | null, sku: string | null, detail: unknown = null) =>
        client.query(
          `INSERT INTO migration_package_items (tenant_id, package_id, kind, source_key, dest_id, sku, detail) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [tenantId, packageId, kind, key, destId, sku, detail == null ? null : JSON.stringify(detail)]
        );

      // stores
      const storeId = new Map<string, string>();
      for (const [code, m] of plan.warehouseMap) {
        if (m.mode === 'map') { storeId.set(code, m.warehouseId); continue; }
        const orig = parsed.warehouses.find((w) => lc(String(w.code)) === code)!;
        const r = await client.query(
          `INSERT INTO shop_warehouses (tenant_id, name, code, location, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [tenantId, m.name, String(orig.code), m.location, orig.active !== false]
        );
        storeId.set(code, r[0].id);
        counts.storesCreated += 1;
        await item('warehouse', code, r[0].id, null, { code: orig.code });
      }

      // categories used by the SKUs written
      const catRows = await client.query(`SELECT id, name, parent_id FROM categories WHERE tenant_id = $1 AND type = 'product' AND deleted_at IS NULL`, [tenantId]);
      const catId = new Map<string, string>(catRows.map((c: any) => [`${c.parent_id ?? ''}|${lc(String(c.name))}`, String(c.id)]));
      const ensureCat = async (name: string, parentId: string | null): Promise<string> => {
        const k = `${parentId ?? ''}|${lc(name)}`;
        const hit = catId.get(k);
        if (hit) return hit;
        const pc = parsed.categories.find((c) => lc(String(c.name)) === lc(name) && (parentId ? !!c.parent : !c.parent));
        const so = pc?.showOn ?? { pos: true, reports: true, mobile: true };
        const id = `shop_cat_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        await client.query(
          `INSERT INTO categories (id, tenant_id, name, type, parent_id, show_on_pos, show_on_reports, show_on_mobile, created_at, updated_at) VALUES ($1, $2, $3, 'product', $4, $5, $6, $7, NOW(), NOW())`,
          [id, tenantId, name, parentId, so.pos !== false, so.reports !== false, so.mobile !== false]
        );
        catId.set(k, id);
        counts.categoriesCreated += 1;
        return id;
      };

      // SKU masters
      const productId = new Map<string, string>();
      for (const s of parsed.skus) {
        const key = lc(s.sku);
        const dest = existing.get(key);
        let main: string | null = null;
        let sub: string | null = null;
        if (writeSku(s) && s.category) {
          main = await ensureCat(s.category, null);
          if (s.subcategory) sub = await ensureCat(s.subcategory, main);
        }
        const img = imageFile.get(key);
        if (!dest) {
          const created: any = await shop.createProduct(tenantId, {
            name: s.name, sku: s.sku, barcode: s.barcode, category_id: sub ? null : main, subcategory_id: sub, unit: s.unit, cost_price: s.costPrice, retail_price: s.retailPrice,
            tax_rate: s.taxRate, reorder_point: s.reorderPoint, image_url: img?.url ?? null, mobile_description: s.description, brand: s.brand, weight: s.weight, weight_unit: s.weightUnit,
            size: s.size, color: s.color, material: s.material, origin_country: s.originCountry, attributes: s.attributes, created_by: actor.id,
          }, { client });
          productId.set(key, created.id);
          counts.skusCreated += 1;
          await item('sku', key, created.id, s.sku, { created: true });
        } else if (plan.masterUpdate.has(key)) {
          productId.set(key, String(dest.id));
          await client.query(
            `UPDATE shop_products SET name = $3, barcode = $4, unit = $5, category_id = $6, subcategory_id = $7, mobile_description = $8, image_url = COALESCE($9, image_url), updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2`,
            [String(dest.id), tenantId, s.name, s.barcode, s.unit, sub ? null : main, sub, s.description, img?.url ?? null]
          );
          counts.skusUpdated += 1;
          await item('sku', key, String(dest.id), s.sku, { created: false, updated: true });
        } else {
          productId.set(key, String(dest.id));
          counts.skusKept += 1;
          await item('sku', key, String(dest.id), s.sku, { created: false, updated: false });
        }
        if (writeSku(s)) {
          // exact values the generic create path does not carry (cost, average cost, flags): the valuation basis must be the package's
          await client.query(
            `UPDATE shop_products SET cost_price = $3, average_cost = $4, retail_price = $5, tax_rate = $6, reorder_point = $7, is_active = $8, sales_deactivated = $9,
               mobile_visible = $10, mobile_price = $11, mobile_sort_order = $12, discount_percentage = COALESCE($13, discount_percentage), is_on_sale = $14, is_pre_order = $15, updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2`,
            [productId.get(key), tenantId, s.costPrice, s.averageCost, s.retailPrice, s.taxRate, s.reorderPoint, s.active, s.salesDeactivated,
              s.mobile?.visible !== false, s.mobile?.price ?? null, s.mobile?.sortOrder ?? null, s.discountPercentage, s.isOnSale === true, s.isPreOrder === true]
          );
          mastersChecked.add(key);
        }
      }

      // Opening Stock: movement + counter + batches, line by line
      const lines = [...plan.included].sort((a, b) => (lc(a.sku) + '|' + lc(a.warehouse)).localeCompare(lc(b.sku) + '|' + lc(b.warehouse)));
      const touched = new Set<string>();
      for (const l of lines) {
        const key = lc(l.sku);
        const pid = productId.get(key)!;
        const wid = storeId.get(lc(l.warehouse))!;
        if (existing.has(key) && !touched.has(pid)) {
          // the destination SKU must still have no stock, no movement, no batch and no reservation at this very moment
          await client.query(`SELECT id FROM shop_products WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [pid, tenantId]);
          const c = (await client.query(
            `SELECT (SELECT COALESCE(SUM(quantity_on_hand), 0) FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2)::text AS on_hand,
                    (SELECT COALESCE(SUM(quantity_reserved), 0) FROM shop_inventory WHERE tenant_id = $1 AND product_id = $2)::text AS reserved,
                    (SELECT COUNT(*) FROM shop_inventory_movements WHERE tenant_id = $1 AND product_id = $2)::int AS m,
                    (SELECT COUNT(*) FROM inventory_batches WHERE tenant_id = $1 AND product_id = $2)::int AS b`, [tenantId, pid]))[0];
          if (Number(c.on_hand) !== 0 || Number(c.reserved) !== 0 || c.m > 0 || c.b > 0) {
            throw new MigrationRefused('DUPLICATE_STOCK_PREVENTED', `${l.sku} received stock, a movement or a reservation after the preview. Opening stock is never added on top of it; nothing was changed.`, 409);
          }
        }
        touched.add(pid);
        // a line whose stock count is 0 brings nothing (its stale batches were rebuilt to 0): no movement, no counter
        if (l.onHand !== 0n) {
          const value2 = roundWideTo2(mul(l.onHand, l.unitCost));
          const mv = await client.query(
            `INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id, reason, user_id, unit_cost, total_cost)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [tenantId, pid, wid, OPENING_STOCK_TYPE, fmt(l.onHand, 2), packageId, OPENING_STOCK_TYPE, actor.id, fmt(l.unitCost, 2), fmt(value2, 2)]
          );
          counts.movements += 1;
          await item('movement', `${key}|${lc(l.warehouse)}`, mv[0].id, l.sku, { quantity: fmt(l.onHand, 2) });
          await client.query(
            `INSERT INTO shop_inventory (tenant_id, product_id, warehouse_id, quantity_on_hand, quantity_reserved, updated_at) VALUES ($1, $2, $3, $4, 0, NOW())
             ON CONFLICT (tenant_id, product_id, warehouse_id) DO UPDATE SET quantity_on_hand = shop_inventory.quantity_on_hand + EXCLUDED.quantity_on_hand, quantity_reserved = 0, updated_at = NOW()`,
            [tenantId, pid, wid, fmt(l.onHand, 2)]
          );
        }
        let n = 0;
        for (const b of l.batches) {
          n += 1;
          const bn = destBatchNo(packageId, b);
          const ins = await client.query(
            `INSERT INTO inventory_batches (tenant_id, product_id, warehouse_id, batch_no, expiry_date, quantity_received, quantity_remaining, cost_price, purchase_bill_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, NULL, COALESCE($9::timestamp, NOW()), NOW()) RETURNING id`,
            [tenantId, pid, wid, bn, b.expiry, b.received, b.remaining, b.cost, b.createdAt]
          );
          counts.batches += 1;
          await item('batch', `${key}|${lc(l.warehouse)}|${n}`, ins[0].id, l.sku, { batchNo: bn, synthetic: b.synthetic });
        }
      }

      // the accounting entry: reported basis (active SKUs), one rounding
      const activeKeys = new Set(parsed.skus.filter((s) => s.active).map((s) => lc(s.sku)));
      const reported = sumWide(lines.filter((l) => activeKeys.has(lc(l.sku))).map((l) => mul(l.onHand, l.unitCost)));
      const amount = roundWideTo2(reported);
      if (amount > 0n) {
        const inv = await accounting.getOrCreateAccountByCode(tenantId, COA.MERCHANDISE_INVENTORY, 'Merchandise Inventory', 'Asset', client);
        const obe = await accounting.getOrCreateAccountByCode(tenantId, COA.OPENING_BALANCE_EQUITY, 'Opening Balance Equity', 'Equity', client);
        const j = (await client.query(
          `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status) VALUES ($1, NOW(), $2, $3, 'Opening', $4, 'Posted') RETURNING id`,
          [tenantId, `OPEN-MIG-${pkg8}`, `${OPENING_STOCK_TYPE} (${parsed.manifest.source?.shopName || 'MyShop'}, package ${pkg8})`, packageId]
        ))[0].id;
        await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, 0)`, [tenantId, j, inv, fmt(amount, 2)]);
        await client.query(`INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, 0, $4)`, [tenantId, j, obe, fmt(amount, 2)]);
        await item('journal', 'opening', j, null, { amount: fmt(amount, 2) });
      }
      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]).catch(() => undefined);

      // read everything back; any difference rolls the whole transaction back
      const expectedImages = new Map([...imageFile].map(([k, v]) => [k, { file: v.file, sha256: v.sha256 }]));
      inTxReport = await reconcile((sql, params) => client.query(sql, params), { tenantId, parsed, ctx, plan, uploadsRoot, expectedImages, mastersChecked });
      if (inTxReport.result !== 'PASS') {
        throw new MigrationRefused('RECONCILIATION_FAILED', `The migration did not reconcile exactly (${inTxReport.checks.filter((c) => !c.ok).map((c) => c.label).join('; ')}). Nothing was changed.`, 500, { report: inTxReport });
      }
      await client.query(`UPDATE migration_packages SET counts = $3::jsonb, totals = $4::jsonb WHERE tenant_id = $1 AND package_id = $2`, [tenantId, packageId, JSON.stringify(counts), JSON.stringify(parsed.manifest.totals)]);
    });
  } catch (err: any) {
    for (const f of writtenFiles) fs.rmSync(f, { force: true });
    if (process.env.MIGRATION_DEBUG) console.error('MIGRATION_DEBUG', err?.stack);
    await attempt('failed', `${err?.code ?? 'ERROR'}: ${err?.message ?? err}`, backup);
    if (err instanceof MigrationRefused) {
      err.extra = { ...err.extra, backup };
      throw err;
    }
    throw new MigrationRefused('MIGRATION_STOPPED', `The migration stopped and nothing was changed (it is all-or-nothing): ${err?.message || err}. A backup made just before it is ${backup}.`, 500, { backup });
  }

  // 5. committed: a fresh read of the destination (not the transaction's own view) is the report the owner keeps
  invalidateInventorySkuListCache(tenantId);
  const expectedImages = new Map([...imageFile].map(([k, v]) => [k, { file: v.file, sha256: v.sha256 }]));
  const report = await reconcile((sql, params) => db.query(sql, params), { tenantId, parsed, ctx, plan, uploadsRoot, expectedImages, mastersChecked });
  await db.query(`UPDATE migration_packages SET result = $3, report = $4::jsonb WHERE tenant_id = $1 AND package_id = $2`, [tenantId, packageId, report.result, JSON.stringify(report)]);
  await attempt('posted', `reconciliation ${report.result}`, backup);
  try {
    const { writeAudit } = await import('../corrections/audit.js');
    await writeAudit(db, tenantId, {
      entity: 'shop', entityId: tenantId, action: 'migration_package_posted', actor: { id: actor.id, name: actor.name ?? '', role: ROLE },
      after: { packageId, contentHash: parsed.manifest.contentHash, counts, backup, result: report.result, excluded: report.excluded.length },
    });
  } catch { /* the books and the registry are the record */ }
  removeStaged(input.stagingId);
  const { notifyDailyReportUpdated } = await import('../dailyReportNotify.js');
  notifyDailyReportUpdated(tenantId).catch(() => undefined);
  return { packageId, result: report.result, backup, counts, report };
}
