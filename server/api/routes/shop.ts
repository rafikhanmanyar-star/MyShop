import { notificationStream } from '../notificationStream.js';
import { editionRouter } from '../editionRouter.js';
import express from 'express';
import { NOT_A_COUNTER } from './lan.js';
import { SalesTaxRefused, getTaxSettings } from '../../services/salesTaxService.js';
import { OpeningCashRefused, getOpeningCashService } from '../../services/openingCashService.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { getShopService } from '../../services/shopService.js';
import { getRiderService } from '../../services/riderService.js';
import { getRiderAuthService } from '../../services/riderAuthService.js';
import { getSalesReturnService, CashRefundRefused } from '../../services/salesReturnService.js';
import { checkPosSale } from '../../services/pos/posControls.js';
import { idempotent } from '../../services/idempotency.js';
import { getHeldSalesService, heldSaleReviewOn } from '../../services/heldSalesService.js';
import { getOfferService } from '../../services/offerService.js';
import { getTenantManagementService } from '../../services/tenantManagementService.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import * as fs from 'fs';
import multer from 'multer';
import path from 'path';
import sharp from 'sharp';
import categoriesRoutes from './categories.js';
import settingsRoutes from './settings.js';
import { hasFeature, type EditionFeature } from '../../config/edition.js';
import { sendPlainError } from '../../utils/plainErrors.js';

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      console.log('📂 Current working directory:', process.cwd());
      const uploadDir = path.resolve(process.cwd(), 'uploads/product');
      if (!fs.existsSync(uploadDir)) {
        console.log('📂 Creating upload directory:', uploadDir);
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      cb(null, uploadDir);
    } catch (err: any) {
      console.error('❌ Multer destination error:', err);
      cb(err, '');
    }
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'product-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ storage });

/** Square WebP icons for mobile category rail (POS Inventory → Categories). */
const categoryIconUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(jpeg|pjpeg|png|webp|gif)$/i.test(file.mimetype);
    cb(null, ok);
  },
});

const router = editionRouter('shop');

console.log('✅ Shop router initialized');

/** 404s a route group whose feature is not part of this edition (see shared/editionFeatures.ts). */
function requireFeature(feature: EditionFeature): express.RequestHandler {
  return (_req, res, next) => {
    if (hasFeature(feature)) return next();
    res.status(404).json({ error: 'Not found' });
  };
}

// Recipe administration excluded.
router.use('/riders', requireFeature('riders'));
router.use('/offers', requireFeature('offers'));
// Pull sync for the browser offline mirror: Cloud's offline queue only. Simple and Network read from the API.
router.use('/sync', requireFeature('offlineSaleQueue'));
// Owner review of held offline sales (UAT F17): switched off in every edition pending a separate decision.
router.use('/held-sales', (_req, res, next) => (heldSaleReviewOn() ? next() : res.status(404).json({ error: 'Not found' })));

/**
 * Simple / Network (Option A): is a change an older version left in a browser already in the books? Read-only.
 * sale → by sale number; purchase bill → by bill number; category → by name; product → by SKU or name;
 * expense / supplier payment → a similar entry (same amount, same day) is only a "possible" match.
 */
router.post('/browser-changes/check', requireFeature('legacyBrowserChanges'), checkRole(['admin']), async (req: any, res) => {
  try {
    const { getDatabaseService } = await import('../../services/databaseService.js');
    const db = getDatabaseService();
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
    const t = req.tenantId;
    const results = [];
    for (const i of items) {
      const ref = i?.ref == null ? null : String(i.ref);
      const amount = Number.isFinite(Number(i?.amount)) ? Number(i.amount) : null;
      const day = i?.date ? String(i.date).slice(0, 10) : null;
      let found: 'yes' | 'possible' | 'no' | 'unknown' = 'unknown';
      let detail = '';
      if (i?.kind === 'sale' && ref) {
        const r = (await db.query(`SELECT id, created_at, grand_total FROM shop_sales WHERE tenant_id = $1 AND sale_number = $2`, [t, ref]))[0];
        found = r ? 'yes' : 'no';
        detail = r ? `sale ${ref} recorded ${new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ')}, PKR ${Number(r.grand_total)}` : `no sale numbered ${ref}`;
      } else if (i?.kind === 'purchase_bill' && ref) {
        const r = (await db.query(`SELECT id FROM purchase_bills WHERE tenant_id = $1 AND bill_number = $2`, [t, ref]))[0];
        found = r ? 'yes' : 'no';
        detail = r ? `bill ${ref} is in Purchases` : `no bill numbered ${ref}`;
      } else if (i?.kind === 'category' && ref) {
        const r = (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND lower(name) = lower($2) LIMIT 1`, [t, ref]).catch(() => []))[0];
        found = r ? 'yes' : 'no';
        detail = r ? `category "${ref}" exists` : `no category "${ref}"`;
      } else if (i?.kind === 'product' && ref) {
        const r = (await db.query(`SELECT id, name FROM shop_products WHERE tenant_id = $1 AND (sku = $2 OR lower(name) = lower($2)) LIMIT 1`, [t, ref]))[0];
        found = r ? 'possible' : 'no';
        detail = r ? `a product "${r.name}" matches` : `no product "${ref}"`;
      } else if (i?.kind === 'expense' && amount != null) {
        const rows = await db.query(`SELECT id FROM expenses WHERE tenant_id = $1 AND amount = $2 ${day ? 'AND expense_date::date = $3::date' : ''} LIMIT 5`, day ? [t, amount, day] : [t, amount]);
        found = rows.length ? 'possible' : 'no';
        detail = rows.length ? `${rows.length} expense(s) of PKR ${amount}${day ? ` on ${day}` : ''} in the books` : `no expense of PKR ${amount}${day ? ` on ${day}` : ''}`;
      } else if (i?.kind === 'supplier_payment' && amount != null) {
        const rows = await db.query(`SELECT id FROM supplier_payments WHERE tenant_id = $1 AND amount = $2 ${day ? 'AND payment_date::date = $3::date' : ''} LIMIT 5`, day ? [t, amount, day] : [t, amount]);
        found = rows.length ? 'possible' : 'no';
        detail = rows.length ? `${rows.length} supplier payment(s) of PKR ${amount} in the books` : `no supplier payment of PKR ${amount}`;
      } else {
        detail = 'cannot be matched automatically; compare by hand';
      }
      results.push({ key: i?.key, found, detail });
    }
    res.json({ results });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Offline sync (bootstrap + incremental) ---
router.get('/sync/bootstrap', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const payload = await getShopService().getSyncBootstrap(req.tenantId);
    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/sync/changes', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const since = typeof req.query?.since === 'string' ? req.query.since : undefined;
    const forPos = req.query?.forPos === '1' || req.query?.forPos === 'true';
    const payload = await getShopService().getSyncChanges(req.tenantId, since, { forPos });
    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/dashboard/overview', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const data = await getShopService().getDashboardOverview(req.tenantId);
    res.json(data);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Today / Unique Customers Today (1.2.14): live, uncached, on the shop's own business day.
router.get('/dashboard/daily-activity', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const raw = typeof req.query.branchId === 'string' ? req.query.branchId : '';
    const data = await getShopService().getDailyActivity(req.tenantId, raw && raw !== 'all' ? raw : null);
    res.set('Cache-Control', 'no-store');
    res.json(data);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/public-test', (_req, res) => {
  res.json({ message: 'Shop routes are working' });
});

// --- Branches (admin: full; pos_cashier: read-only for shift start location) ---
router.get('/branches', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const branches = await getShopService().getBranches(req.tenantId);
    res.json(branches);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/branches', checkRole(['admin']), async (req: any, res) => {
  try {
    const branchId = await getShopService().createBranch(req.tenantId, req.body);
    res.status(201).json({ id: branchId, message: 'Branch registered successfully' });
  } catch (error: any) {
    sendPlainError(res, error, 'branches'); // uat.29 R-5
  }
});

router.put('/branches/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getShopService().updateBranch(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Branch updated successfully' });
  } catch (error: any) {
    sendPlainError(res, error, 'branches'); // uat.29 R-5
  }
});

router.get('/branches/:id/delete-status', checkRole(['admin']), async (req: any, res) => {
  try {
    const status = await getShopService().getBranchDeleteStatus(req.tenantId, req.params.id);
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/branches/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getShopService().deleteBranch(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Branch deleted successfully' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Delivery riders (Stage 6 rider app): admin manages accounts & passwords ---
router.get('/riders', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const riders = await getRiderService().listByTenant(req.tenantId);
    res.json(riders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/riders', checkRole(['admin']), async (req: any, res) => {
  try {
    const { name, phone, password } = req.body;
    if (!name || !phone || !password) {
      return res.status(400).json({ error: 'name, phone, and password are required' });
    }
    const created = await getRiderAuthService().createRiderWithPassword(req.tenantId, { name, phone, password });
    res.status(201).json(created);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/riders/:id/password', checkRole(['admin']), async (req: any, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'password is required' });
    await getRiderAuthService().setPassword(req.tenantId, req.params.id, password);
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.patch('/riders/:id/active', checkRole(['admin']), async (req: any, res) => {
  try {
    const isActive = req.body?.is_active;
    if (typeof isActive !== 'boolean') return res.status(400).json({ error: 'is_active (boolean) is required' });
    await getRiderService().setActiveStatus(req.tenantId, req.params.id, isActive);
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/riders/:id/activity', checkRole(['admin']), async (req: any, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
    const rows = await getRiderService().getActivity(req.tenantId, req.params.id, limit);
    res.json(rows);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Warehouses ---
router.get('/warehouses', async (req: any, res) => {
  try {
    const warehouses = await getShopService().getWarehouses(req.tenantId);
    res.json(warehouses);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/warehouses', async (req: any, res) => {
  try {
    const warehouseId = await getShopService().createWarehouse(req.tenantId, req.body);
    res.status(201).json({ id: warehouseId, message: 'Warehouse created successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Terminals ---
router.get('/terminals', async (req: any, res) => {
  try {
    const terminals = await getShopService().getTerminals(req.tenantId);
    res.json(terminals);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/terminals', async (req: any, res) => {
  try {
    const terminalId = await getShopService().createTerminal(req.tenantId, req.body);
    res.status(201).json({ id: terminalId, message: 'Terminal registered successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/terminals/:id', async (req: any, res) => {
  try {
    await getShopService().updateTerminal(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Terminal updated successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/terminals/:id', async (req: any, res) => {
  try {
    await getShopService().deleteTerminal(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Terminal removed successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Categories (WP-20: reads for all roles, writes owner-only) ---
router.use('/categories', categoriesRoutes);

// --- Shop brands (POS + mobile filter) ---
router.get('/brands', async (req: any, res) => {
  try {
    const rows = await getShopService().getShopBrands(req.tenantId);
    res.json(rows);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/brands', async (req: any, res) => {
  try {
    const id = await getShopService().createShopBrand(req.tenantId, req.body);
    res.status(201).json({ id, message: 'Brand created' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/brands/:id', async (req: any, res) => {
  try {
    await getShopService().updateShopBrand(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Brand updated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/brands/:id', async (req: any, res) => {
  try {
    await getShopService().deleteShopBrand(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Brand deleted' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Products ---
router.get('/products', async (req: any, res) => {
  try {
    if (!req.tenantId) {
      console.warn('❌ Missing tenantId for products request');
      return res.status(400).json({ success: false, message: 'Missing tenantId', code: 'MISSING_TENANT' });
    }

    // Determine tenant fallback (using tenantId instead of organization_id)
    const tenantId = req.tenantId;


    // Attempt DB fetch
    const products = await getShopService().getProducts(tenantId);

    if (!products) {
      console.warn('⚠️ No records returned, defaulting to empty array');
      return res.json([]);
    }

    console.log(`✅ Loaded ${products.length} products successfully.`);
    res.json(products);
  } catch (error: any) {
    console.error('❌ Error fetching products:', error);
    try {
      const logPath = path.resolve(process.cwd(), 'server_errors.log');
      fs.appendFileSync(logPath, '\nERROR:\n' + error.stack + '\n');
    } catch (e) { }

    // Return structured error as per prompt instruction
    res.status(500).json({
      success: false,
      message: 'Failed to fetch products',
      code: 'PRODUCT_FETCH_FAILED'
    });
  }
});

router.get('/popular-products', async (req: any, res) => {
  try {
    const limit = parseInt(req.query.limit as string) || 10;
    const products = await getShopService().getPopularProducts(req.tenantId, limit);
    res.json(products);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/products/:id', async (req: any, res) => {
  try {
    if (!req.tenantId) {
      return res.status(400).json({ success: false, message: 'Missing tenantId', code: 'MISSING_TENANT' });
    }
    const row = await getShopService().getProductById(req.tenantId, req.params.id);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    res.json({ success: true, message: 'OK', data: row });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || 'Failed to load product' });
  }
});

router.post('/products', async (req: any, res) => {
  try {
    const data = await getShopService().createProduct(req.tenantId, {
      ...req.body,
      created_by: req.userId,
    });
    res.status(201).json({ success: true, message: 'Product saved successfully', data });
  } catch (error: any) {
    const msg = error.message || 'Failed to create product';
    const status = /required|already exists/i.test(msg) ? 400 : 500;
    res.status(status).json({ success: false, message: msg });
  }
});

router.put('/products/:id', async (req: any, res) => {
  try {
    const data = await getShopService().updateProduct(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Product updated successfully', data });
  } catch (error: any) {
    const msg = error.message || 'Failed to update product';
    const status = /not found|already exists|no matching row/i.test(msg) ? 400 : 500;
    res.status(status).json({ success: false, message: msg });
  }
});

router.get('/products/:id/delete-status', async (req: any, res) => {
  try {
    const status = await getShopService().getProductDeleteStatus(req.tenantId, req.params.id);
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/products/:id', async (req: any, res) => {
  try {
    await getShopService().deleteProduct(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Product deleted successfully' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/upload-image', (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      console.error('❌ Multer error:', err);
      return res.status(400).json({ error: `Multer upload error: ${err.message}` });
    } else if (err) {
      console.error('❌ Unknown upload error:', err);
      return res.status(500).json({ error: `Upload error: ${err.message}` });
    }

    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }
      const imageUrl = `/uploads/product/${req.file.filename}`;
      console.log('✅ Image uploaded successfully:', imageUrl);
      res.json({ imageUrl });
    } catch (error: any) {
      console.error('❌ Post-upload error:', error);
      res.status(500).json({ error: error.message });
    }
  });
});

router.post('/upload-category-icon', checkRole(['admin']), (req, res, next) => {
  categoryIconUpload.single('image')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    }
    if (err) {
      return res.status(500).json({ error: err.message || 'Upload failed' });
    }
    try {
      const file = (req as any).file as { buffer: Buffer } | undefined;
      if (!file?.buffer?.length) {
        return res.status(400).json({ error: 'No image uploaded (use JPEG, PNG, WebP, or GIF).' });
      }
      const uploadDir = path.resolve(process.cwd(), 'uploads/category');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const filename = `cat-${Date.now()}-${Math.round(Math.random() * 1e9)}.webp`;
      const outPath = path.join(uploadDir, filename);
      await sharp(file.buffer)
        .rotate()
        .resize(256, 256, { fit: 'cover', position: 'centre' })
        .webp({ quality: 86 })
        .toFile(outPath);
      const imageUrl = `/uploads/category/${filename}`;
      res.json({ imageUrl });
    } catch (error: any) {
      console.error('Category icon processing error:', error);
      res.status(500).json({ error: error.message || 'Could not process image' });
    }
  });
});

router.get('/debug-uploads', (req: any, res) => {
  try {
    const uploadDir = path.resolve(process.cwd(), 'uploads/product');
    const exists = fs.existsSync(uploadDir);
    if (!exists) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    // Test write
    const testFile = path.join(uploadDir, 'test-write.txt');
    fs.writeFileSync(testFile, 'Test write at ' + new Date().toISOString());

    const files = fs.readdirSync(uploadDir);
    const uploadsRoot = path.resolve(process.cwd(), 'uploads');
    const allFolders = fs.existsSync(uploadsRoot) ? fs.readdirSync(uploadsRoot) : [];

    res.json({
      cwd: process.cwd(),
      uploadDir,
      exists,
      allFoldersInUploads: allFolders,
      filesInProductFolder: files,
      testFileCreated: fs.existsSync(testFile),
      tenantId: req.tenantId
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Inventory ---
router.get('/inventory', async (req: any, res) => {
  try {
    const t0 = Date.now();
    const inventory = await getShopService().getInventory(req.tenantId);
    res.setHeader('X-Response-Time-Ms', String(Date.now() - t0));
    res.json(inventory);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Paginated SKU + stock summary (optimized for large catalogs). */
router.get('/inventory/skus', async (req: any, res) => {
  try {
    const t0 = Date.now();
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(5000, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const stockFilter = typeof req.query.stockFilter === 'string' ? req.query.stockFilter : 'all';
    const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : undefined;
    const sortDirRaw = typeof req.query.sortDir === 'string' ? req.query.sortDir.toLowerCase() : '';
    const sortDir = sortDirRaw === 'desc' ? 'desc' : 'asc';
    const skipCache =
      req.query.skipCache === '1' ||
      req.query.skipCache === 'true' ||
      req.query.refresh === '1';
    const forPos =
      req.query.forPos === '1' ||
      req.query.forPos === 'true' ||
      req.query.pos === '1';
    const result = await getShopService().listInventorySkus(req.tenantId, {
      page,
      limit,
      search,
      stockFilter,
      sortBy,
      sortDir,
      skipCache,
      forPos,
    });
    res.setHeader('X-Response-Time-Ms', String(Date.now() - t0));
    res.json({ ...result, routeMs: Date.now() - t0 });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/inventory/count',checkRole(['admin','accountant']),async(req:any,res)=>{
  try{res.json(await getShopService().reviewCounts(req.tenantId,req.user.userId,req.body))}
  catch(e:any){res.status(e.statusCode||409).json({error:e.message})}
})
// uat.33 (Rafi, 27 Dec, item 3): adjust and transfer are on the Stock screen and Inventory > Adjustments, which only the owner
// can open (App.tsx /inventory, every edition), so the server now refuses other roles too. Counts keep their own route.
router.post('/inventory/adjust', checkRole(['admin']), async (req: any, res) => {
  try {
    // uat.32/33: an opening load is only for the imports, and a count line only for the count review.
    const { openingLoad: _openingLoad, countLine: _countLine, ...body } = req.body ?? {};
    const userId = req.user?.userId || 'system';
    // uat.32 review M-1: the posting depends on the type, so only the two kinds the screens make are accepted. A transfer
    // moves both legs at once (it used to send only the source leg, and the units never arrived).
    if (body.type === 'Transfer') {
      if (!body.destinationWarehouseId) return res.status(400).json({ error: 'Choose the destination warehouse for the transfer.' });
      return res.status(200).json(await getShopService().transferStock(req.tenantId, {
        productId: body.productId, sourceWarehouseId: body.warehouseId, destinationWarehouseId: body.destinationWarehouseId,
        quantity: Number(body.quantity), referenceId: body.referenceId, reason: body.reason, userId,
      }));
    }
    if (body.type !== 'Adjustment') return res.status(400).json({ error: 'Unknown stock change type.' });
    const result = await getShopService().adjustInventory(req.tenantId, { ...body, userId });
    res.status(200).json(result);
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

router.get('/inventory/movements', async (req: any, res) => {
  try {
    const productId = req.query.productId as string;
    const maxRows = Math.min(10000, Math.max(1, parseInt(String(req.query.limit || '5000'), 10) || 5000));
    const movements = await getShopService().getInventoryMovements(req.tenantId, productId, maxRows);
    res.json(movements);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/inventory/expiry-summary', async (req: any, res) => {
  try {
    const product=String(req.query.productId||''),warehouse=String(req.query.warehouseId||'');
    if(product&&warehouse) {
      const rows=await getShopService().getAdjustmentLots(req.tenantId,product,warehouse);
      return res.json({rows});
    }
    const summary = await getShopService().getInventoryExpirySummary(req.tenantId);
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.patch('/inventory/batches/:batchId/expiry', async (req: any, res) => {
  try {
    const expiryDate = req.body?.expiryDate;
    const row = await getShopService().updateInventoryBatchExpiry(
      req.tenantId,
      req.params.batchId,
      expiryDate
    );
    res.json(row);
  } catch (error: any) {
    const msg = error?.message || 'Failed to update batch expiry';
    const status = msg === 'Batch not found' ? 404 : 400;
    res.status(status).json({ error: msg });
  }
});

// --- Sales (Admin/Cashier) ---
router.get('/sales', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const raw = req.query?.days;
    const days = raw != null && raw !== '' ? parseInt(String(raw), 10) : null;
    const sales = await getShopService().getSales(req.tenantId, {
      hybridBuyer: req.userRole==='admin', branch:req.branchId,
      days: days != null && Number.isFinite(days) && days > 0 ? days : null,
    });
    res.json(sales);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/sales', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  // WP-05 Shop Network: checkout only on a registered counter (a revoked one is refused at once).
  if (hasFeature('lanPairing') && !req.device) {
    return res.status(403).json({ error: NOT_A_COUNTER, code: 'DEVICE_NOT_REGISTERED' });
  }
  try {
    // Who sells comes from the session only; shiftId in the body is a request the service checks (UAT F11).
    const { userId: _u, userRole: _r, ...rest } = req.body ?? {};
    const body = { ...rest, userId: req.userId ?? null, userRole: req.userRole ?? null };
    // WP-05-7 (Shop Network): the sale's terminal is the approved device's own, never one named in the request.
    if (hasFeature('lanPairing')) body.terminalId = req.device?.terminalId ?? null;
    const pm = (body.paymentMethod || '').toLowerCase();
    if (pm.includes('khata') && !body.customerId) {
      return res.status(400).json({ error: 'Customer is required when payment method is Khata / Credit' });
    }
    // WP-08: the day (Simple), the counter's shift (Network/Cloud) and approvals, before anything is posted.
    const { approvalToken, ...saleBody } = body;
    await checkPosSale(req.tenantId, { ...saleBody, approvalToken }, { userId: req.userId ?? null, role: req.userRole ?? null, deviceTerminalId: req.device?.terminalId ?? null });
    const result = await getShopService().createSale(req.tenantId, saleBody);
    if (req.timedout) return;
    const saleId = typeof result === 'object' && result?.id != null ? result.id : result;
    const barcode_value = typeof result === 'object' && result?.barcode_value != null ? result.barcode_value : undefined;
    res.status(201).json({ id: saleId, barcode_value, message: 'Sale completed successfully' });
  } catch (error: any) {
    if (req.timedout) return;
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code, heldId: (error as any).heldId, ...((error as any).reasons ? { reasons: (error as any).reasons } : {}) });
    if (error instanceof SalesTaxRefused) return res.status(400).json({ error: error.message, code: error.code, detail: error.detail });
    const message = (error && typeof error === 'object' && 'message' in error)
      ? error.message
      : String(error ?? 'Internal server error');
    const safeMessage = message || 'Internal server error';
    console.error('POST /shop/sales failed:', safeMessage, error);
    const isClientError =
      /insufficient stock|deactivated sku|must have at least|customer required|payment account|not found|cannot be combined/i.test(
        safeMessage
      );
    res.status(isClientError ? 400 : 500).json({ error: safeMessage });
  }
});

// Sales returns — nested under /sales/returns (primary; avoids hyphen/proxy quirks). Legacy /sales-returns aliases below.
router.get('/sales/returns', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const rows = await getSalesReturnService().listReturns(req.tenantId);
    res.json(rows);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Held offline sales: the owner's review list, and post / decline (owner only, reason required, audited).
router.get('/held-sales', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getHeldSalesService().list(req.tenantId, req.query.status === 'all' ? 'all' : 'held'));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});
router.post('/held-sales/:id/post', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getHeldSalesService().post(req.tenantId, req.params.id, {
      mode: req.body?.mode, shiftId: req.body?.shiftId, note: req.body?.note, reason: req.body?.reason,
      actor: { id: req.userId, role: req.userRole, name: req.user?.name ?? req.user?.username ?? '' },
    }));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    res.status(/insufficient stock|not found/i.test(String(error?.message)) ? 400 : 500).json({ error: error.message });
  }
});
router.post('/held-sales/:id/preview', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getHeldSalesService().preview(req.tenantId, req.params.id, {
      mode: req.body?.mode, shiftId: req.body?.shiftId, note: req.body?.note, reason: req.body?.reason,
      actor: { id: req.userId, role: req.userRole, name: req.user?.name ?? req.user?.username ?? '' },
    }));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    res.status(/insufficient stock|not found/i.test(String(error?.message)) ? 400 : 500).json({ error: error.message });
  }
});
router.post('/held-sales/:id/decline', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getHeldSalesService().decline(req.tenantId, req.params.id, {
      reason: req.body?.reason, goodsTaken: req.body?.goodsTaken, cashKept: req.body?.cashKept, overageNotThisSale: req.body?.overageNotThisSale === true,
      actor: { id: req.userId, role: req.userRole, name: req.user?.name ?? '' },
    }));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    res.status(500).json({ error: error.message });
  }
});

// UAT F10 reconciliation: past cash refunds no drawer accounts for (read-only), and the owner's audited decision.
router.get('/sales/returns/unattributed-cash', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getSalesReturnService().listUnattributedCashRefunds(req.tenantId));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/sales/returns/:id/attribute-drawer', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getSalesReturnService().attributeCashRefundToDrawer(req.tenantId, req.params.id, {
      shiftId: String(req.body?.shiftId ?? ''), reason: String(req.body?.reason ?? ''), dryRun: req.body?.dryRun === true,
      actor: { id: req.userId, name: req.user?.name ?? req.user?.username ?? '', role: req.userRole },
    }));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    res.status(500).json({ error: error.message });
  }
});

router.get('/sales/returns/:id', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const row = await getSalesReturnService().getReturnById(req.tenantId, req.params.id);
    if (!row) return res.status(404).json({ error: 'Return not found' });
    res.json(row);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * A return as the service takes it: who refunds comes from the session only (UAT F10). The body cannot name the user,
 * the role, or a shift/terminal for the refund; only drawerShiftId, which the service checks (open, this shop, and the
 * cashier's own for a cashier).
 */
function returnInputFromRequest(req: any) {
  const { userId: _u, userRole: _r, shiftId: _s, terminalId: _t, ...body } = req.body ?? {};
  return { ...body, userId: req.userId ?? null, userRole: req.userRole ?? null, drawerShiftId: body.drawerShiftId ?? null };
}

router.post('/sales/returns', checkRole(['admin', 'pos_cashier']), idempotent('sales_return.create'), async (req: any, res) => {
  try {
    res.status(201).json(await getSalesReturnService().createReturn(req.tenantId, returnInputFromRequest(req)));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    const status = /not found|void|already|exceeds|required|Invalid|Use FULL|return type|whole number|cannot be negative|must be positive/i.test(String(error.message)) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to create return' });
  }
});

router.get('/sales-returns', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const rows = await getSalesReturnService().listReturns(req.tenantId);
    res.json(rows);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/sales-returns/:id', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const row = await getSalesReturnService().getReturnById(req.tenantId, req.params.id);
    if (!row) return res.status(404).json({ error: 'Return not found' });
    res.json(row);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/sales-returns', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    res.status(201).json(await getSalesReturnService().createReturn(req.tenantId, returnInputFromRequest(req)));
  } catch (error: any) {
    if (error instanceof CashRefundRefused) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    const status = /not found|void|already|exceeds|required|Invalid|Use FULL|return type|whole number|cannot be negative|must be positive/i.test(String(error.message)) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to create return' });
  }
});

// --- Loyalty ---
router.get('/loyalty/members', async (req: any, res) => {
  try {
    const members = await getShopService().getLoyaltyMembers(req.tenantId);
    res.json(members);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/loyalty/members', async (req: any, res) => {
  try {
    const memberId = await getShopService().createLoyaltyMember(req.tenantId, req.body);
    res.status(201).json({ id: memberId, message: 'Member enrolled successfully' });
  } catch (error: any) {
    const msg = String(error?.message || '');
    const status =
      /Invalid phone|already exists|Phone number is required/i.test(msg) ? 400 : 500;
    res.status(status).json({ error: msg || 'Failed to enroll member' });
  }
});

router.put('/loyalty/members/:id', async (req: any, res) => {
  try {
    await getShopService().updateLoyaltyMember(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Member updated successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/loyalty/members/:id', async (req: any, res) => {
  try {
    await getShopService().deleteLoyaltyMember(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Member removed successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Policies ---
router.get('/policies', async (req: any, res) => {
  try {
    const policies = await getShopService().getPolicies(req.tenantId);
    res.json(policies);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// WP-10 decision Q5: settings writes are owner-only.
// WP-08-Q6: sales-tax settings (Settings › Accounting). Off unless the owner registers the shop; audited.
router.get('/sales-tax', async (req: any, res) => {
  try {
    const db = getDatabaseService();
    const t = await getTaxSettings(db, req.tenantId);
    const rated = (await db.query(`SELECT COUNT(*) AS n FROM shop_products WHERE tenant_id = $1 AND COALESCE(tax_rate, 0) > 0`, [req.tenantId]))[0];
    res.json({ ...t, itemsWithRate: Number(rated?.n) || 0 });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/sales-tax', checkRole(['admin']), async (req: any, res) => {
  try {
    const b = req.body ?? {};
    const registered = b.registered === true;
    const inclusive = b.inclusive === true;
    const registrationNo = String(b.registrationNo ?? '').trim();
    const defaultRate = Number(b.defaultRate ?? 0);
    if (registered && (!registrationNo || registrationNo.length > 40)) {
      return res.status(400).json({ error: 'Enter the sales-tax registration number (up to 40 characters).', code: 'TAX_REGISTRATION_REQUIRED' });
    }
    if (!Number.isFinite(defaultRate) || defaultRate < 0 || defaultRate > 100) {
      return res.status(400).json({ error: 'The default rate must be between 0 and 100 %.', code: 'TAX_RATE_INVALID' });
    }
    const db = getDatabaseService();
    const before = await getTaxSettings(db, req.tenantId);
    await db.transaction(async (tx: any) => {
      await tx.query(
        `INSERT INTO shop_policies (tenant_id, sales_tax_registered, sales_tax_registration_no, tax_inclusive, default_tax_rate, sales_tax_needs_review, updated_at)
         VALUES ($1, $2, $3, $4, $5, FALSE, NOW())
         ON CONFLICT (tenant_id) DO UPDATE SET sales_tax_registered = $2, sales_tax_registration_no = $3, tax_inclusive = $4,
           default_tax_rate = $5, sales_tax_needs_review = FALSE, updated_at = NOW()`,
        [req.tenantId, registered, registered ? registrationNo : null, inclusive, defaultRate]
      );
      const { writeAudit } = await import('../../services/corrections/audit.js');
      await writeAudit(tx, req.tenantId, {
        entity: 'settings', entityId: 'sales_tax', action: 'sales_tax_settings_changed',
        actor: { id: req.userId, name: req.user?.username ?? '', role: req.userRole }, reason: b.reason ? String(b.reason).slice(0, 300) : null,
        before: { registered: before.registered, inclusive: before.inclusive, registrationNo: before.registrationNo, defaultRate: before.defaultRate, needsReview: before.needsReview },
        after: { registered, inclusive, registrationNo: registered ? registrationNo : null, defaultRate },
      });
    });
    res.json(await getTaxSettings(db, req.tenantId));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Opening cash in the books (owner direction 2026-09-29): a one-time opening balance for a new shop, and an
// owner-reviewed reconciliation (preview, then confirm that exact preview) for an existing one. Owner only; nothing
// posts by itself. The counted float of each day is never journaled.
const cashActor = (req: any) => ({ id: String(req.userId ?? ''), role: String(req.userRole ?? ''), name: req.user?.name ?? req.user?.username ?? '' });
const cashFail = (res: express.Response, e: any) =>
  e instanceof OpeningCashRefused
    ? res.status(e.statusCode).json({ error: e.message, code: e.code, ...e.extra })
    : res.status(500).json({ error: e?.message || 'Cash in the books failed' });

router.get('/cash/books', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    res.json(await getOpeningCashService().status(req.tenantId));
  } catch (e) {
    cashFail(res, e);
  }
});

router.post('/cash/opening-balance', checkRole(['admin']), idempotent('cash.opening_balance'), async (req: any, res) => {
  try {
    res.status(201).json(await getOpeningCashService().recordOpeningBalance(req.tenantId, cashActor(req), req.body ?? {}));
  } catch (e) {
    cashFail(res, e);
  }
});

router.post('/cash/reconciliation/preview', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getOpeningCashService().previewReconciliation(req.tenantId, cashActor(req), req.body ?? {}));
  } catch (e) {
    cashFail(res, e);
  }
});

router.post('/cash/reconciliation', checkRole(['admin']), idempotent('cash.reconciliation'), async (req: any, res) => {
  try {
    res.status(201).json(await getOpeningCashService().confirmReconciliation(req.tenantId, cashActor(req), req.body ?? {}));
  } catch (e) {
    cashFail(res, e);
  }
});

router.post('/policies', checkRole(['admin']), async (req: any, res) => {
  try {
    const policies = await getShopService().updatePolicies(req.tenantId, req.body);
    res.json(policies);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Bank Accounts (Admin/Accountant: full; pos_cashier: read-only for POS & Collect Payment) ---
router.get('/bank-accounts', checkRole(['admin', 'accountant', 'pos_cashier']), async (req: any, res) => {
  try {
    const activeOnly = req.query.activeOnly !== 'false';
    const list = await getShopService().getBankAccounts(req.tenantId, activeOnly, req.app.locals.hybridAccountRoles);
    res.json(list);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/bank-accounts', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const id = await getShopService().createBankAccount(req.tenantId, req.body);
    res.status(201).json({ id, message: 'Bank account created' });
  } catch (error: any) {
    const status = error.statusCode === 409 || error.statusCode === 400 ? error.statusCode : 500;
    res.status(status).json({ error: error.message });
  }
});

router.put('/bank-accounts/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getShopService().updateBankAccount(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Bank account updated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/bank-accounts/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getShopService().deleteBankAccount(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Bank account deactivated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Vendors (for Procurement) ---
router.get('/vendors', async (req: any, res) => {
  try {
    const list = await getShopService().getVendors(req.tenantId);
    res.json(list);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/vendors', async (req: any, res) => {
  try {
    const vendor = await getShopService().createVendor(req.tenantId, req.body);
    res.status(201).json(vendor);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/vendors/:id', async (req: any, res) => {
  try {
    await getShopService().updateVendor(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Vendor updated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/vendors/:id', async (req: any, res) => {
  try {
    await getShopService().deleteVendor(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Vendor deactivated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Logged-in staff (sidebar; any authenticated shop user) ---
router.get('/users/logged-in-count', async (req: any, res) => {
  try {
    const users = await getShopService().getLoggedInUsers(req.tenantId);
    res.json({ count: users.length, users });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Users (Admin Only) ---
router.get('/users', checkRole(['admin']), async (req: any, res) => {
  try {
    const list = await getShopService().getUsers(req.tenantId);
    res.json(list);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/users', checkRole(['admin']), async (req: any, res) => {
  try {
    const userId = await getShopService().createUser(req.tenantId, req.body);
    res.status(201).json({ id: userId, message: 'User created' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/users/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getShopService().updateUser(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'User updated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/users/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getShopService().deleteUser(req.tenantId, req.params.id);
    res.json({ success: true, message: 'User deactivated' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Organization profile for sidebar / header (any authenticated shop user) ---
router.get('/organization', async (req: any, res) => {
  try {
    const row = await getTenantManagementService().getTenantById(req.tenantId);
    if (!row) return res.status(404).json({ error: 'Organization not found' });

    let branch_name: string | null = null;
    if (req.branchId) {
      const branches = await getShopService().getBranches(req.tenantId);
      const branch = (branches as { id: string; name: string }[]).find((b) => b.id === req.branchId);
      branch_name = branch?.name?.trim() || null;
    }

    res.json({
      id: row.id,
      name: row.name?.trim() || '',
      company_name: row.company_name?.trim() || '',
      phone: row.phone?.trim() || null,
      address: row.address?.trim() || null,
      logo_url: row.logo_url?.trim() || null,
      slug: row.slug?.trim() || null,
      branch_name,
      timezone: row.timezone,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Current organization (tenant row); admin can view/edit own tenant ---
router.get('/tenant', checkRole(['admin']), async (req: any, res) => {
  try {
    const row = await getTenantManagementService().getTenantById(req.tenantId);
    if (!row) return res.status(404).json({ error: 'Tenant not found' });
    res.json(row);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/tenant', checkRole(['admin']), async (req: any, res) => {
  try {
    const row = await getTenantManagementService().updateTenant(req.tenantId, req.body || {});
    res.json(row);
  } catch (error: any) {
    const msg = error.message || 'Update failed';
    if (msg.includes('not found')) return res.status(404).json({ error: msg });
    if (msg.includes('already uses')) return res.status(409).json({ error: msg });
    res.status(400).json({ error: msg });
  }
});

// --- Branding ---
router.get('/branding', async (req: any, res) => {
  try {
    const branding = await getShopService().getTenantBranding(req.tenantId);
    res.json(branding);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/branding', checkRole(['admin']), async (req: any, res) => {
  try {
    const branding = await getShopService().updateTenantBranding(req.tenantId, req.body);
    res.json(branding);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Regional settings (shop timezone) ---
router.get('/regional-settings', checkRole(['admin', 'accountant', 'pos_cashier']), async (req: any, res) => {
  try {
    const row = await getTenantManagementService().getTenantById(req.tenantId);
    if (!row) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ timezone: row.timezone });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/regional-settings', checkRole(['admin']), async (req: any, res) => {
  try {
    const tz = req.body?.timezone;
    if (!tz || typeof tz !== 'string') {
      return res.status(400).json({ error: 'timezone is required' });
    }
    const row = await getTenantManagementService().updateTenant(req.tenantId, { timezone: tz });
    res.json({ timezone: row.timezone });
  } catch (error: any) {
    const msg = error.message || 'Update failed';
    if (msg.includes('Invalid IANA')) return res.status(400).json({ error: msg });
    res.status(400).json({ error: msg });
  }
});

// --- POS Settings ---
router.get('/pos-settings', async (req: any, res) => {
  try {
    const settings = await getShopService().getPosSettings(req.tenantId);
    res.json(settings);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/pos-settings', checkRole(['admin']), async (req: any, res) => {
  try {
    const settings = await getShopService().updatePosSettings(req.tenantId, req.body);
    res.json(settings);
  } catch (error: any) {
    res.status(500).json({ error: error.message, message: error.message });
  }
});

// --- Receipt Settings (pos_receipt_settings) ---
router.get('/receipt-settings', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const settings = await getShopService().getReceiptSettings(req.tenantId);
    let mobile_order_url: string | null = null;
    const rider_app_url = (process.env.RIDER_APP_URL || 'http://localhost:5180').replace(/\/$/, '');
    try {
      const { getMobileCustomerService } = await import('../../services/mobileCustomerService.js');
      const slug = await getMobileCustomerService().getOrCreateSlug(req.tenantId);
      const baseUrl = process.env.MOBILE_APP_URL || 'http://localhost:5175';
      mobile_order_url = `${baseUrl}/${slug}`;
    } catch (_) {
      // Mobile ordering not set up or slug error
    }
    res.json({ ...settings, mobile_order_url, rider_app_url });
  } catch (error: any) {
    res.status(500).json({ error: error.message, message: error.message });
  }
});

router.post('/receipt-settings', checkRole(['admin']), async (req: any, res) => {
  try {
    const settings = await getShopService().updateReceiptSettings(req.tenantId, req.body);
    let mobile_order_url: string | null = null;
    const rider_app_url = (process.env.RIDER_APP_URL || 'http://localhost:5180').replace(/\/$/, '');
    try {
      const { getMobileCustomerService } = await import('../../services/mobileCustomerService.js');
      const slug = await getMobileCustomerService().getOrCreateSlug(req.tenantId);
      const baseUrl = process.env.MOBILE_APP_URL || 'http://localhost:5175';
      mobile_order_url = `${baseUrl}/${slug}`;
    } catch (_) {}
    res.json({ ...settings, mobile_order_url, rider_app_url });
  } catch (error: any) {
    res.status(500).json({ error: error.message, message: error.message });
  }
});

// --- Sale reprint (increment reprint_count) ---
router.post('/sales/:id/reprint', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const sale = await getShopService().incrementReprintCount(req.tenantId, req.params.id);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    res.json(sale);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Sale by invoice number (for barcode SALE|tenant|invoice lookup) ---
router.get('/sales/by-invoice/:saleNumber', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const sale = await getShopService().getSaleByInvoiceNumber(req.tenantId, req.params.saleNumber);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    res.json(sale);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/sales/return-eligibility/:saleId', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const data = await getSalesReturnService().getReturnEligibility(req.tenantId, req.params.saleId);
    if (!data) return res.status(404).json({ error: 'Sale not found' });
    res.json(data);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Mobile order number (same as shown in the app / POS) — for sales returns on completed mobile orders. */
router.get(
  '/sales/mobile-return-eligibility/:orderNumber',
  checkRole(['admin', 'pos_cashier', 'accountant']),
  async (req: any, res) => {
    try {
      const data = await getSalesReturnService().getMobileOrderReturnEligibilityByOrderNumber(
        req.tenantId,
        req.params.orderNumber
      );
      if (!data) return res.status(404).json({ error: 'Mobile order not found' });
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// --- WP-10 Settings API (approvals, general, per-section locks) ---
router.use('/settings', settingsRoutes);

// --- Legacy shop-wide Settings edit lock (clients before WP-10; new clients use /settings/locks/:section) ---
// Only the owner can hold it: other roles get a no-op lock so an older cashier or accountant
// client that merely opens Settings can no longer lock the owner out.
router.get('/settings/edit-lock', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const status = await getShopService().getSettingsEditLock(req.tenantId);
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/settings/edit-lock', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const action = req.body?.action as string | undefined;
    const userId = req.userId;
    const userName = (req.body?.userName as string | undefined)?.trim() || req.user?.username || null;
    if (!userId) {
      return res.status(400).json({ error: 'Missing user context' });
    }
    const holdsLocks = req.user?.role === 'admin';
    if (!holdsLocks && (action === 'acquire' || action === 'heartbeat')) {
      return res.json({ acquired: true, ok: true, expiresAt: new Date(Date.now() + 90_000).toISOString(), readOnly: true });
    }
    if (action === 'acquire') {
      const result = await getShopService().acquireSettingsEditLock(req.tenantId, userId, userName);
      if (!result.acquired) {
        return res.status(409).json({
          error: 'Settings are being edited by another user',
          message: `${result.lockedBy.userName || 'Another user'} is currently editing Settings. Please wait until they finish.`,
          lockedBy: result.lockedBy,
        });
      }
      return res.json({ acquired: true, expiresAt: result.expiresAt });
    }
    if (action === 'heartbeat') {
      const result = await getShopService().heartbeatSettingsEditLock(req.tenantId, userId);
      if (!result.ok) {
        return res.status(409).json({
          error: 'Settings edit lock lost',
          message: 'Your edit session expired or another user is editing Settings. Please refresh the page.',
        });
      }
      return res.json({ ok: true, expiresAt: result.expiresAt });
    }
    if (action === 'release') {
      await getShopService().releaseSettingsEditLock(req.tenantId, userId);
      return res.json({ released: true });
    }
    return res.status(400).json({ error: 'Invalid action. Use acquire, heartbeat, or release.' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Offers (promotions for mobile) ---
router.get('/offers', checkRole(['admin']), async (req: any, res) => {
  try {
    const offers = await getOfferService().listOffers(req.tenantId);
    res.json(offers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/offers', checkRole(['admin']), async (req: any, res) => {
  try {
    const id = await getOfferService().createOffer(req.tenantId, req.body);
    res.status(201).json({ id, message: 'Offer created' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/offers/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    const offer = await getOfferService().getOfferById(req.tenantId, req.params.id);
    if (!offer) return res.status(404).json({ error: 'Offer not found' });
    res.json(offer);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/offers/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getOfferService().updateOffer(req.tenantId, req.params.id, req.body);
    res.json({ success: true, message: 'Offer updated' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/offers/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    await getOfferService().softDeleteOffer(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Offer deactivated' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Realtime (SSE): same pg_notify channel as accounting daily stream — for POS/cashier refresh on returns, etc.
router.get('/realtime/stream', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  const tenantId = req.tenantId;
  return notificationStream(req, res, {
    pool: () => getDatabaseService().getPool(),
    connected: { tenantId },
    channels: ['daily_report_updated'],
    receive(msg, send) {
      try {
        const payload = JSON.parse(msg.payload ?? '');
        if (payload.tenantId === tenantId) {
          send({ type: payload.type || 'daily_report_updated', ...payload });
        }
      } catch (err) {
        console.error('SSE shop realtime parse error:', err);
      }
    },
  });
});

export default router;
