import { cloudRouting } from '../middleware/cloudRouting.js';
import { clientUpdateGate } from './middleware/clientUpdateGate.js';
import express from 'express';
import path from 'path';
import cors from 'cors';
import timeout from 'connect-timeout';
import { getDatabaseService } from '../services/databaseService.js';
import { staffRouter } from '../hybrid/orderingApi.js';
import { publicationRouter } from '../hybrid/publication.js';
import { connectorEnabled } from '../hybrid/store.js';
import { tenantMiddleware } from '../middleware/tenantMiddleware.js';
import authRoutes from './routes/auth.js';
import shopRoutes from './routes/shop.js';
import forecastRoutes from './routes/forecast.js';
import mobileRoutes from './routes/mobile.js';
import riderRoutes from './routes/rider.js';
import mobileOrdersRoutes from './routes/mobileOrders.js';
import { shopVoiceOrdersRouter, mobileVoiceOrdersRouter } from './routes/voiceOrders.js';
import { shopOrderCenterRouter } from './routes/orderCenter.js';
import accountingRoutes from './routes/accounting.js';
import expensesRoutes from './routes/expenses.js';
import customerFeedbackRoutes from './routes/customerFeedback.js';
import procurementRoutes from './routes/procurement.js';
import procurementDemandRoutes from './routes/procurementDemand.js';
import shiftsRoutes from './routes/shifts.js';
import dayRoutes from './routes/day.js';
import posRoutes from './routes/pos.js';
import khataRoutes from './routes/khata.js';
import correctionsRoutes from './routes/corrections.js';
import { legacyRefusalRecorder } from '../services/corrections/legacyRefusals.js';
import dataRoutes from './routes/data.js';
import reportsRoutes from './routes/reports.js';
import platformTenantsRoutes from './routes/platformTenants.js';
import platformAuthRoutes from './routes/platformAuth.js';
import { platformJwtMiddleware } from '../middleware/platformAdminMiddleware.js';
import { createUploadsMiddleware } from '../middleware/uploadsMiddleware.js';
import { evaluateVersionCheck } from '../services/appVersionService.js';
import { EDITION, MODE, IS_STANDALONE, hasFeature, type EditionFeature } from '../config/edition.js';
import { describeTimezonePolicy } from '../utils/timezonePolicy.js';
import { getDataEpoch } from '../services/dataEpoch.js';
import setupRoutes from './routes/setup.js';
import { maintenance, restoreIncomplete, restoreIncompleteGuard } from '../services/backupService.js';
import { keepDatabaseTextOffScreen } from '../utils/plainErrors.js';
import { adminLanRouter, attachDevice, publicLanRouter } from './routes/lan.js';
import { networkDeviceGuard } from './middleware/networkDeviceGuard.js';
import { getAppVersion } from '../config/appVersion.js';
import fs from 'node:fs';

const uploadsPath = path.resolve(process.cwd(), 'uploads');

/** CORS origin list (CORS_ORIGIN env, comma-separated; defaults to the local dev servers). */
export function getCorsOrigins(): string[] {
  return process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
    : ['http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:5180', 'http://localhost:5190'];
}

/** Builds the Express app (routes + middleware) without listening or touching the database. */
export function createApp(publication?: import('../hybrid/publication.js').Publication, orders?: import('../hybrid/orders.js').Local): express.Express {
  const app = express();
  // Review H-5: a JSON error in a database's own words is answered in plain words; the words go to the log.
  app.use(keepDatabaseTextOffScreen);
  app.locals.hybridOrders = !!(IS_STANDALONE && orders && connectorEnabled());
  const clientDistPath = IS_STANDALONE ? process.env.CLIENT_DIST_PATH : undefined;
  const boundary = IS_STANDALONE ? undefined : cloudRouting(process.env);
  if (!IS_STANDALONE && getDatabaseService().getType() !== 'postgres') throw new Error('Cloud requires PostgreSQL');
  if (!IS_STANDALONE && !boundary) throw new Error('Missing cloud routing');
  if (boundary) app.use(boundary);
  const corsOrigins = getCorsOrigins();

  /** Standalone/LAN: allow localhost and private-network origins (terminals load the UI from the Main PC). */
  const PRIVATE_NETWORK_ORIGIN =
    /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/;

  app.use(cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (Electron file://, mobile apps, server-to-server)
      if (
        boundary || !origin ||
        corsOrigins.includes('*') ||
        corsOrigins.includes(origin) ||
        (IS_STANDALONE && PRIVATE_NETWORK_ORIGIN.test(origin))
      ) {
        callback(null, true);
      } else {
        console.warn(`⚠️ CORS blocked origin: ${origin}`);
        callback(null, false);
      }
    },
    credentials: true,
  }));

  app.use(timeout('30s'));
  app.use(express.json({ limit: '10mb' }));

  app.use((req, _res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    next();
  });

  // Serve uploaded files (local disk; optional REMOTE_UPLOADS_ORIGIN fallback for cloud DB + local API dev)
  if (IS_STANDALONE) app.use('/uploads', ...createUploadsMiddleware(uploadsPath));
  // No global filesystem mount on the hosted API. A tenant media adapter requires separate review.


  // WP-12: while a backup is being restored, every other request waits (counters show a maintenance screen).
  app.use('/api', (req, res, next) => {
    // /health, and the progress of the restore itself (the screen polls it while the counters show the maintenance screen)
    if (!maintenance.active || req.path === '/health' || req.path.startsWith('/shop/data/full-backup/jobs/')) return next();
    res.status(503).json({ error: 'Restoring a backup. MyShop is back in about a minute.', code: 'MAINTENANCE', since: maintenance.since });
  });

  // uat.29 R-1: after an incomplete restore the shop is not safe to use. Reading still works (so Settings opens), but nothing
  // can be changed except signing in and backup/restore, until a restore completes.
  if (IS_STANDALONE) app.use('/api', restoreIncompleteGuard);

  // Health check (public)
  app.get('/api/health', async (_req, res) => {
    try {
      const dbHealthy = await getDatabaseService().healthCheck();
      const uptimeSeconds = Math.floor(process.uptime());
      res.json({
        status: dbHealthy ? 'healthy' : 'degraded',
        database: dbHealthy ? 'connected' : 'disconnected',
        timestamp: new Date().toISOString(),
        uptimeSeconds,
        edition: EDITION,
        mode: MODE,
        appVersion: getAppVersion(),
        // Changes when the shop's data is replaced by a restore: a screen with business context saved from before must resolve it again.
        ...(IS_STANDALONE ? { dataEpoch: getDataEpoch() } : {}),
        // The offline editions state their time-zone policy (storage zone, process zone): historical times never depend on Windows.
        ...(IS_STANDALONE ? { timezone: (() => { try { return describeTimezonePolicy(); } catch { return undefined; } })() } : {}), // uat.31: never fails on half-restored data
        ...(maintenance.active ? { maintenance: maintenance.reason } : {}),
        // uat.31: an in-progress marker is not a warning while that restore is still running
        ...(IS_STANDALONE && restoreIncomplete() && !(maintenance.active && restoreIncomplete()!.inProgress) ? { restoreIncomplete: restoreIncomplete() } : {}),
      });
    } catch (error) {
      res.status(503).json({ status: 'unhealthy', database: 'error', edition: EDITION, mode: MODE,
        ...(IS_STANDALONE && restoreIncomplete() ? { restoreIncomplete: restoreIncomplete() } : {}) }); // review H-3
    }
  });

  if (IS_STANDALONE) app.get('/api/test', (_req, res) => {
    res.json({ message: 'API is working' });
  });

  /** Public mobile app version policy (Play Store in-app updates + force-update gate). */
  app.get('/api/app-version', (req, res) => {
    const currentVersion = String(req.query.currentVersion ?? req.query.version ?? '').trim();
    const buildRaw = req.query.build ?? req.query.versionCode;
    const currentBuild =
      buildRaw != null && buildRaw !== '' ? parseInt(String(buildRaw), 10) : undefined;

    const policyOnly = req.query.policyOnly === '1' || req.query.policyOnly === 'true';

    if (!currentVersion && !policyOnly) {
      res.status(400).json({ error: 'currentVersion query parameter is required' });
      return;
    }

    const evaluation = currentVersion
      ? evaluateVersionCheck({
          currentVersion,
          currentBuild: Number.isFinite(currentBuild) ? currentBuild : undefined,
        })
      : null;

    const policy = evaluation?.policy ?? evaluateVersionCheck({ currentVersion: '0.0.0' }).policy;

    res.json({
      latestVersion: policy.latestVersion,
      minimumSupportedVersion: policy.minimumSupportedVersion,
      forceUpdate: policy.forceUpdate,
      releaseNotes: policy.releaseNotes,
      ...(policy.minimumAndroidVersionCode != null
        ? { minimumAndroidVersionCode: policy.minimumAndroidVersionCode }
        : {}),
      ...(evaluation
        ? {
            updateAvailable: evaluation.updateAvailable,
            forceUpdateRequired: evaluation.forceUpdateRequired,
          }
        : {}),
    });
  });

  // CB-2: an out-of-date staff screen (a browser without X-MyShop-Client, or older than MYSHOP_MIN_CLIENT_VERSION)
  // is told to reload before it can sign in or change anything; other callers are not affected. Off unless
  // MYSHOP_CLIENT_GATE=on (or =audit, which only records callers); api/middleware/clientUpdateGate.ts.
  app.use(['/api/shop', '/api/auth', '/api/setup'], clientUpdateGate);

  // WP-05 Shop Network: which registered machine sent the request, on sign-in and on every shop request; then
  // WP-05-2/7: a session is used only on the PC it was signed in on, and money is recorded only from the Main PC or an
  // approved counter (api/middleware/networkDeviceGuard.ts).
  if (hasFeature('lanPairing')) {
    app.use(['/api/auth/login', '/api/shop'], attachDevice);
    app.use('/api/shop', networkDeviceGuard(getDatabaseService()));
  }

  // Public routes (no auth required)
  app.use('/api/auth', authRoutes);
  if (IS_STANDALONE) app.use('/api/setup', setupRoutes);

  // ── Cloud-only surfaces (never mounted in the offline editions; see shared/editionFeatures.ts) ──
  if (hasFeature('platformAdmin')) {
    // Platform JWT remains mandatory behind the control host guard.
    app.use('/api/platform/auth', platformAuthRoutes);
    app.use('/api/platform/tenants', platformJwtMiddleware, platformTenantsRoutes);
  }
  if (hasFeature('mobileOrders')) {
    // Mobile ordering routes (mix of public + customer-authenticated)
    app.use('/api/mobile', mobileRoutes);
  }
  if (hasFeature('voiceOrders')) app.use('/api/mobile/voice-orders', mobileVoiceOrdersRouter);
  if (hasFeature('riders')) app.use('/api/rider', riderRoutes);

  if (IS_STANDALONE) app.get('/api/shop-test', (_req, res) => {
    res.json({ message: 'Public shop test works' });
  });

  // Protected routes (auth required) — mount more specific paths first so they are not swallowed by /api/shop
  const dbService = getDatabaseService();
  // WP-05 Shop Network pairing and terminals (Network only; 404 in Simple and Cloud).
  if (hasFeature('lanPairing')) {
    app.use('/api/lan', publicLanRouter);
    app.use('/api/lan', tenantMiddleware(dbService), adminLanRouter);
  }
  // WP-17: record each refused old edit/delete (409 USE_CORRECTIONS) so an out-of-date screen's operator is told later.
  if (IS_STANDALONE) app.use('/api/shop', legacyRefusalRecorder);
  // Cloud-only /api/shop groups: mounted when the edition has the feature, otherwise answered with a
  // plain 404 so the /api/shop catch-all (tenant auth → 401) never swallows them.
  const mountShopFeature = (feature: EditionFeature, mountPath: string, router: express.RequestHandler) => {
    if (hasFeature(feature)) app.use(mountPath, tenantMiddleware(dbService), router);
    else app.use(mountPath, (_req, res) => res.status(404).json({ error: 'Not found' }));
  };
  mountShopFeature('forecast', '/api/shop/forecast', forecastRoutes);
  mountShopFeature('mobileOrders', '/api/shop/mobile-orders', mobileOrdersRoutes);
  mountShopFeature('voiceOrders', '/api/shop/voice-orders', shopVoiceOrdersRouter);
  mountShopFeature('orderCenter', '/api/shop/order-center', shopOrderCenterRouter);
  if (app.locals.hybridOrders && orders) {
    const p=orders.posting;
    if(p)app.locals.reportWarehouse={tenant:p.tenant,branch:p.branch,warehouse:orders.warehouse};
    if(p)app.locals.hybridAccountRoles={tenant:p.tenant,cashCode:p.cashCode,differenceCode:p.differenceCode};
    app.use('/api/shop/hybrid-orders', tenantMiddleware(dbService), staffRouter(orders));
  }
  if (IS_STANDALONE && publication && connectorEnabled()) {
    app.use('/api/shop/publication', tenantMiddleware(dbService), publicationRouter(publication));
  }
  app.use('/api/shop/accounting', tenantMiddleware(dbService), accountingRoutes);
  app.use('/api/shop/expenses', tenantMiddleware(dbService), expensesRoutes);
  mountShopFeature('customerFeedback', '/api/shop/customer-feedback', customerFeedbackRoutes);
  app.use('/api/shop/procurement/demand', tenantMiddleware(dbService), procurementDemandRoutes);
  app.use('/api/shop/procurement', tenantMiddleware(dbService), procurementRoutes);
  app.use('/api/shop/shifts', tenantMiddleware(dbService), shiftsRoutes);
  app.use('/api/shop/pos', tenantMiddleware(dbService), posRoutes);
  // WP-21: Simple's day. Mounted only there; elsewhere /api/shop/day falls through to 404.
  if (EDITION === 'simple') app.use('/api/shop/day', tenantMiddleware(dbService), dayRoutes);
  app.use('/api/shop/khata', tenantMiddleware(dbService), khataRoutes);
  app.use('/api/shop/corrections', tenantMiddleware(dbService), correctionsRoutes);
  // WP-12 / brief D20: whole-database backup and restore exist only where the database holds one shop.
  if (EDITION === 'cloud') app.use(['/api/shop/data/backups', '/api/shop/data/full-backup'], (_req, res) => res.status(404).json({ error: 'Not found' }));
  if (IS_STANDALONE) app.use('/api/shop/data', tenantMiddleware(dbService), dataRoutes);
  app.use('/api/shop/reports', tenantMiddleware(dbService), reportsRoutes);
  app.use('/api/shop', tenantMiddleware(dbService), shopRoutes);

  // Platform admin UI (static HTML). Serve index without 308 redirect — avoids ERR_TOO_MANY_REDIRECTS
  // behind some proxies (e.g. Render) when slash normalization fights the redirect to /platform-admin/.
  const platformAdminDir = path.resolve(process.cwd(), 'public', 'platform-admin');
  if (hasFeature('platformAdmin') && fs.existsSync(platformAdminDir)) {
    const portalIndex = path.join(platformAdminDir, 'index.html');
    const sendPlatformAdmin = (_req: express.Request, res: express.Response) => {
      res.sendFile(portalIndex);
    };
    app.get('/platform-admin', sendPlatformAdmin);
    app.get('/platform-admin/', sendPlatformAdmin);
    app.use('/platform-admin', express.static(platformAdminDir, { index: false }));
    console.log('🖥️  Platform admin UI: /platform-admin and /platform-admin/');
  }

  // Serve static client (Electron mode)
  if (clientDistPath) {
    app.use(express.static(clientDistPath));
  }

  if (clientDistPath) {
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/uploads')) return next();
      // Unmatched /api/* would otherwise fall through and yield a non-JSON 404 (confusing the client).
      if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'Not found', path: req.path });
      }
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  // Error handling
  app.use((err: any, _req: any, res: any, _next: any) => {
    console.error('❌ Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
