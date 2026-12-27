import { editionRouter } from '../editionRouter.js';
import express from 'express';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { getDataImportService } from '../../services/dataImportService.js';
import bcrypt from 'bcryptjs';
import { BackupError, getBackupService } from '../../services/backupService.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { isCloud } from '../../config/edition.js';

const router = editionRouter('shop/data');

// --- Backup and restore (WP-12): Simple and the Network Main PC only. Cloud keeps its data in the cloud database
// and has Data Export instead (brief D20 / §4): there a whole-database dump or restore would cover every shop. ---
const offlineOnly: express.RequestHandler = (_req, res, next) => (isCloud() ? res.status(404).json({ error: 'Not found' }) : next());
const sendBackupError = (res: express.Response, e: any, fallback: string) => {
  if (e instanceof BackupError) res.status(e.status).json({ error: e.message, code: e.code });
  else res.status(500).json({ error: e?.message || fallback });
};

router.get('/backups', offlineOnly, checkRole(['admin', 'accountant']), async (_req: any, res) => {
  try {
    res.json(await getBackupService().listBackups());
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to list backups');
  }
});

router.get('/backups/status', offlineOnly, checkRole(['admin', 'accountant']), async (_req: any, res) => {
  try {
    res.json(await getBackupService().status());
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to read the backup status');
  }
});

router.post('/backups', offlineOnly, checkRole(['admin', 'accountant']), async (_req: any, res) => {
  try {
    res.status(201).json(await getBackupService().createBackup('manual'));
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to create backup');
  }
});

router.get('/backups/settings', offlineOnly, checkRole(['admin', 'accountant']), async (_req: any, res) => {
  try {
    res.json(await getBackupService().getSettings());
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to read the backup settings');
  }
});

router.put('/backups/settings', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const b = req.body ?? {};
    res.json(await getBackupService().saveSettings({ dailyTime: b.dailyTime, secondFolder: b.secondFolder ?? null, keepSecond: b.keepSecond }, req.userId ?? null));
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to save the backup settings');
  }
});

/** Restore: the owner types the shop name and their password (checked here, not only in the screen). */
router.post('/backups/restore', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const filename = req.body?.filename ?? req.body?.id;
    if (!filename || typeof filename !== 'string') return res.status(400).json({ error: 'Backup filename is required' });
    const db = getDatabaseService();
    const t = (await db.query("SELECT COALESCE(NULLIF(company_name, ''), name) AS n FROM tenants WHERE id = $1", [req.tenantId]))[0];
    const typed = String(req.body?.shopName ?? '').trim().toLowerCase();
    if (!t || typed !== String(t.n).trim().toLowerCase()) {
      return res.status(400).json({ error: 'Type the shop name exactly to confirm.', code: 'SHOP_NAME_MISMATCH' });
    }
    const u = (await db.query('SELECT password FROM users WHERE id = $1 AND tenant_id = $2', [req.userId, req.tenantId]))[0];
    if (!u?.password || !(await bcrypt.compare(String(req.body?.password ?? ''), u.password))) {
      return res.status(403).json({ error: 'The owner password is not correct.', code: 'BAD_PASSWORD' });
    }
    const r = await getBackupService().restoreBackup(filename);
    res.json({ success: true, preRestore: r.preRestore, pictures: r.pictures, message: 'The backup was restored. A safety backup of the data before the restore was made first.' });
  } catch (e: any) {
    sendBackupError(res, e, 'Failed to restore backup');
  }
});

// --- Full Backup & Restore (.myshopbackup, encrypted). Owner only, Simple / Network main PC only; Cloud answers 404 for every route.
// The passphrase is read from the request body, used for that call and never stored or logged. Long operations are jobs the screen polls. ---
const fullFail = async (res: express.Response, e: any) => {
  const { describeError } = await import('../../services/backup/full/fullBackupService.js');
  const d = describeError(e);
  res.status(d.status).json(d.body);
};
const fullRef = (b: any) => (b?.ref && typeof b.ref === 'object' ? b.ref : b?.fileRef);

router.get('/full-backup/history', offlineOnly, checkRole(['admin', 'accountant']), async (_req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    const s = getFullBackupService();
    res.json({ backups: s.list(), restores: await s.restores(), safety: await s.safetyBackups(), folder: s.fullDir() });
  } catch (e) {
    await fullFail(res, e);
  }
});

router.post('/full-backup/create', offlineOnly, checkRole(['admin']), express.json({ limit: '64kb' }), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.status(202).json(getFullBackupService().startCreate(req.body?.passphrase));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.get('/full-backup/jobs/:id', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.json(getFullBackupService().getJob(String(req.params.id)));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.post('/full-backup/upload', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.status(201).json(await getFullBackupService().receiveUpload(req));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.delete('/full-backup/upload/:id', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    getFullBackupService().discardUpload(String(req.params.id));
    res.json({ success: true });
  } catch (e) {
    await fullFail(res, e);
  }
});

router.post('/full-backup/verify', offlineOnly, checkRole(['admin']), express.json({ limit: '64kb' }), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.status(202).json(getFullBackupService().startVerify(fullRef(req.body), req.body?.passphrase));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.post('/full-backup/preview', offlineOnly, checkRole(['admin']), express.json({ limit: '64kb' }), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.json(await getFullBackupService().preview(fullRef(req.body), req.body?.passphrase, { acknowledgeUserCollisions: !!req.body?.decisions?.acknowledgeUserCollisions, acknowledgeReplace: !!req.body?.decisions?.acknowledgeReplace }));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.post('/full-backup/restore', offlineOnly, checkRole(['admin']), express.json({ limit: '64kb' }), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    const job = await getFullBackupService().startRestore(
      fullRef(req.body), req.body?.passphrase, { acknowledgeUserCollisions: !!req.body?.decisions?.acknowledgeUserCollisions, acknowledgeReplace: !!req.body?.decisions?.acknowledgeReplace },
      { password: req.body?.confirm?.password, shopName: req.body?.confirm?.shopName }, { userId: String(req.userId), tenantId: String(req.tenantId) }, bcrypt.compare,
    );
    res.status(202).json(job);
  } catch (e) {
    await fullFail(res, e);
  }
});

router.get('/full-backup/restores/:id/report', offlineOnly, checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    res.json(await getFullBackupService().restoreReport(String(req.params.id)));
  } catch (e) {
    await fullFail(res, e);
  }
});

router.get('/full-backup/files/:name', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const { getFullBackupService } = await import('../../services/backup/full/fullBackupService.js');
    const s = getFullBackupService();
    const file = s.resolve({ kind: 'history', name: String(req.params.name) });
    const fs = await import('node:fs');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(fs.statSync(file).size));
    res.setHeader('Content-Disposition', `attachment; filename="${String(req.params.name)}"`);
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    await fullFail(res, e);
  }
});

// --- WP-12 / D3: the portable MyShop export (.zip). Export: owner and accountant, every edition (a shop's own data).
// Import: owner, Simple / Network Main PC, into a new empty shop only (a backup is made first). ---
router.get('/export/portable', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const { getPortableService } = await import('../../services/portable/portableService.js');
    const out = await getPortableService().exportShop(req.tenantId, { includeSales: req.query.sales === '1' || req.query.sales === 'true' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('X-MyShop-Export-Counts', JSON.stringify(out.manifest.counts));
    res.send(out.zip);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'The export failed.' });
  }
});

router.post('/import/portable', checkRole(['admin']), express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '512mb' }), async (req: any, res) => {
  try {
    const { getPortableService, PortableRefused } = await import('../../services/portable/portableService.js');
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a MyShop export file (.zip).', code: 'EXPORT_FILE_MISSING' });
      res.json(await getPortableService().importShop(req.tenantId, req.body, { id: String(req.userId ?? ''), name: req.user?.name }));
    } catch (e: any) {
      if (e instanceof PortableRefused) return res.status(e.statusCode).json({ error: e.message, code: e.code, ...e.extra });
      throw e;
    }
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'The import failed.' });
  }
});

// --- MyShop migration package (1.2.9-uat): current product + stock state, with pictures, costs and batches. Export: owner, every
// edition (the shared export service; Cloud gets this one action only). Preview / post / history: owner, Simple / Network main PC only. ---
const MIGRATION_MAX_BYTES = 2 * 1024 ** 3;
const sendMigrationError = (res: express.Response, e: any, fallback: string) => {
  if (e && typeof e.statusCode === 'number' && e.code) return res.status(e.statusCode).json({ error: e.message, code: e.code, ...(e.extra ?? {}) });
  if (e && typeof e.status === 'number' && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  return res.status(500).json({ error: e?.message || fallback });
};

router.get('/migration/export', checkRole(['admin']), async (req: any, res) => {
  try {
    const { getMigrationService } = await import('../../services/migration/migrationService.js');
    const out = await getMigrationService().exportPackage(req.tenantId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('X-MyShop-Migration-Package', out.manifest.packageId);
    res.setHeader('X-MyShop-Migration-Counts', JSON.stringify(out.manifest.counts));
    res.send(out.zip);
  } catch (e: any) {
    sendMigrationError(res, e, 'The migration package could not be made.');
  }
});

router.post('/migration/preview', offlineOnly, checkRole(['admin']), async (req: any, res) => {
  try {
    const { getMigrationService, assertStandalone } = await import('../../services/migration/migrationService.js');
    assertStandalone();
    const { receivePackage, removeStaged } = await import('../../services/migration/migrationStaging.js');
    const { stagingId } = await receivePackage(req.tenantId, req, MIGRATION_MAX_BYTES);
    try {
      res.json(await getMigrationService().preview(req.tenantId, stagingId));
    } catch (e) {
      removeStaged(stagingId);
      throw e;
    }
  } catch (e: any) {
    sendMigrationError(res, e, 'The package could not be checked.');
  }
});

router.post('/migration/post', offlineOnly, checkRole(['admin']), express.json({ limit: '5mb' }), async (req: any, res) => {
  try {
    const { getMigrationService } = await import('../../services/migration/migrationService.js');
    const stagingId = String(req.body?.stagingId ?? '');
    if (!stagingId) return res.status(400).json({ error: 'Preview the package first.', code: 'STAGING_MISSING' });
    res.json(await getMigrationService().post(req.tenantId, { id: String(req.userId ?? ''), name: req.user?.name }, { stagingId, decisions: req.body?.decisions }));
  } catch (e: any) {
    sendMigrationError(res, e, 'The migration failed.');
  }
});

router.get('/migration/packages', offlineOnly, checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const { getMigrationService } = await import('../../services/migration/migrationService.js');
    res.json(await getMigrationService().listPackages(req.tenantId));
  } catch (e: any) {
    sendMigrationError(res, e, 'The migration history could not be read.');
  }
});

router.get('/migration/packages/:packageId', offlineOnly, checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const { getMigrationService } = await import('../../services/migration/migrationService.js');
    res.json(await getMigrationService().getPackage(req.tenantId, String(req.params.packageId)));
  } catch (e: any) {
    sendMigrationError(res, e, 'The migration package could not be read.');
  }
});

// WP-10 decision Q1: Data import / export is owner-only.
router.post(
  '/import/skus',
  checkRole(['admin']),
  async (req: any, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const result = await getDataImportService().validateAndImportSkus(req.tenantId, rows, {
        canCreateCategories: req.user?.role === 'admin',
      });
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message || 'Import failed', errors: [{ row: 0, message: e.message || 'Import failed' }] });
    }
  }
);

router.post(
  '/import/inventory',
  checkRole(['admin']),
  async (req: any, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const result = await getDataImportService().validateAndImportInventory(req.tenantId, rows, req.user?.userId);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message || 'Import failed', errors: [{ row: 0, message: e.message || 'Import failed' }] });
    }
  }
);

router.post(
  '/import/bills',
  checkRole(['admin']),
  async (req: any, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const result = await getDataImportService().validateAndImportBills(req.tenantId, rows);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message || 'Import failed', errors: [{ row: 0, message: e.message || 'Import failed' }] });
    }
  }
);

router.post(
  '/import/payments',
  checkRole(['admin']),
  async (req: any, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const result = await getDataImportService().validateAndImportPayments(req.tenantId, rows);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message || 'Import failed', errors: [{ row: 0, message: e.message || 'Import failed' }] });
    }
  }
);

export default router;
