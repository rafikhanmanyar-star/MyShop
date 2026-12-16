import 'dotenv/config';
import express from 'express';
import { cloudRouting } from '../middleware/cloudRouting.js';
import path from 'path';
import cors from 'cors';
import timeout from 'connect-timeout';
import { getDatabaseService } from '../services/databaseService.js';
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
import khataRoutes from './routes/khata.js';
import dataRoutes from './routes/data.js';
import reportsRoutes from './routes/reports.js';
import { startReportExportWorker } from '../services/reporting/reportExportWorker.js';
import platformTenantsRoutes from './routes/platformTenants.js';
import platformAuthRoutes from './routes/platformAuth.js';
import { platformAdminMiddleware, platformJwtMiddleware } from '../middleware/platformAdminMiddleware.js';
import { runMigrations } from '../scripts/run-migrations.js';
import { createUploadsMiddleware } from '../middleware/uploadsMiddleware.js';
import { getPlatformAuthService } from '../services/platformAuthService.js';
import { getMobileOrderService } from '../services/mobileOrderService.js';
import { evaluateVersionCheck } from '../services/appVersionService.js';
import { fileURLToPath } from 'url';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsPath = path.resolve(process.cwd(), 'uploads');

const app = express();
const dbService = getDatabaseService();
// Apply the hostname boundary before CORS, uploads, static pages or any API handler.
const routing = dbService.getType() === 'postgres' ? cloudRouting(process.env) : undefined;
if (routing) app.use(routing);
const clientDistPath = process.env.CLIENT_DIST_PATH;
const PORT = parseInt(process.env.PORT || '3001', 10);
const HOST = '0.0.0.0';

// CORS — With CORS_ORIGIN=* (see render.yaml) every browser origin is allowed, including the rider
// static site on Render. If you replace * with a comma-separated list, add your rider PWA origin
// (e.g. https://myshop-rider.onrender.com) alongside the mobile and POS dev origins.
const corsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
  : ['http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:5180', 'http://localhost:5190'];

app.use(cors({
  origin: (origin, callback) => {
    // In split-host mode the routing middleware has already checked the origin.
    if (routing) return callback(null, true);
    // Allow requests with no origin (Electron file://, mobile apps, server-to-server)
    if (!origin || corsOrigins.includes('*') || corsOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.warn(`⚠️ CORS blocked origin: ${origin}`);
      callback(null, true);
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
app.use('/uploads', ...createUploadsMiddleware(uploadsPath));
console.log('📂 Serving uploads from:', uploadsPath);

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
    });
  } catch (error) {
    res.status(503).json({ status: 'unhealthy', database: 'error' });
  }
});

app.get('/api/test', (_req, res) => {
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

// Public routes (no auth required)
app.use('/api/auth', authRoutes);

// Cloud control requires an administrator session even when an automation secret exists.
app.use('/api/platform/auth', platformAuthRoutes);
app.use('/api/platform/tenants', routing ? platformJwtMiddleware : platformAdminMiddleware, platformTenantsRoutes);

// Mobile ordering routes (mix of public + customer-authenticated)
app.use('/api/mobile', mobileRoutes);
app.use('/api/mobile/voice-orders', mobileVoiceOrdersRouter);
app.use('/api/rider', riderRoutes);

app.get('/api/shop-test', (_req, res) => {
  res.json({ message: 'Public shop test works' });
});

// Protected routes (auth required) — mount more specific paths first so they are not swallowed by /api/shop
app.use('/api/shop/forecast', tenantMiddleware(dbService), forecastRoutes);
app.use('/api/shop/mobile-orders', tenantMiddleware(dbService), mobileOrdersRoutes);
app.use('/api/shop/voice-orders', tenantMiddleware(dbService), shopVoiceOrdersRouter);
app.use('/api/shop/order-center', tenantMiddleware(dbService), shopOrderCenterRouter);
app.use('/api/shop/accounting', tenantMiddleware(dbService), accountingRoutes);
app.use('/api/shop/expenses', tenantMiddleware(dbService), expensesRoutes);
app.use('/api/shop/customer-feedback', tenantMiddleware(dbService), customerFeedbackRoutes);
app.use('/api/shop/procurement/demand', tenantMiddleware(dbService), procurementDemandRoutes);
app.use('/api/shop/procurement', tenantMiddleware(dbService), procurementRoutes);
app.use('/api/shop/shifts', tenantMiddleware(dbService), shiftsRoutes);
app.use('/api/shop/khata', tenantMiddleware(dbService), khataRoutes);
app.use('/api/shop/data', tenantMiddleware(dbService), dataRoutes);
app.use('/api/shop/reports', tenantMiddleware(dbService), reportsRoutes);
app.use('/api/shop', tenantMiddleware(dbService), shopRoutes);

// Platform admin UI (static HTML). Serve index without 308 redirect — avoids ERR_TOO_MANY_REDIRECTS
// behind some proxies (e.g. Render) when slash normalization fights the redirect to /platform-admin/.
const platformAdminDir = path.resolve(process.cwd(), 'public', 'platform-admin');
if (fs.existsSync(platformAdminDir)) {
  const portalIndex = path.join(platformAdminDir, dbService.getType() === 'postgres' ? 'companies.html' : 'index.html');
  const sendPlatformAdmin = (_req: express.Request, res: express.Response) => {
    res.set('Cache-Control', 'no-store').sendFile(portalIndex);
  };
  app.get('/platform-admin', sendPlatformAdmin);
  app.get('/platform-admin/', sendPlatformAdmin);
  app.get('/platform-admin/index.html', sendPlatformAdmin);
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

// Start server
async function start() {
  try {
    console.log('🚀 Starting MyShop API Server...');
    console.log(`📦 Environment: ${process.env.NODE_ENV || 'development'}`);

    // Run migrations
    try {
      console.log('🔄 Running database migrations...');
      await runMigrations();
      console.log('✅ Migrations complete');
      try {
        // Cloud administrators are provisioned separately, never from built-in credentials.
        if (dbService.getType() === 'sqlite') await getPlatformAuthService().ensureDefaultSuperAdmin();
      } catch (seedErr) {
        console.warn(
          '⚠️ Platform super admin seed skipped:',
          seedErr instanceof Error ? seedErr.message : seedErr
        );
      }
    } catch (migError) {
      console.error('⚠️ Migration failed - skipping for now:', migError instanceof Error ? migError.message : migError);
    }

    // Verify DB connection
    try {
      const healthy = await getDatabaseService().healthCheck();
      if (healthy) {
        console.log('✅ Database connection verified');
      } else {
        console.warn('⚠️ Database connection check failed - server starting anyway');
      }
    } catch (dbError) {
      console.warn('⚠️ Database health check threw an error - server starting anyway');
    }

    app.listen(PORT, HOST, () => {
      console.log(`✅ MyShop API running at http://${HOST}:${PORT}`);
      console.log(`📡 CORS origins: ${corsOrigins.join(', ')}`);
    });

    startReportExportWorker();

    // Release quantity_reserved on stale Pending mobile orders (TTL in mobile_ordering_settings).
    if (process.env.DISABLE_MOBILE_PENDING_RESERVATION_SWEEP !== 'true') {
      const sweepMs = parseInt(process.env.MOBILE_PENDING_RESERVATION_SWEEP_MS || '', 10);
      const intervalMs = Number.isFinite(sweepMs) && sweepMs >= 60_000 ? sweepMs : 5 * 60_000;
      const runSweep = () => {
        getMobileOrderService()
          .expireStalePendingReservations()
          .then((r) => {
            if (r.cancelled > 0) {
              console.log(`[mobile] Auto-cancelled ${r.cancelled} stale pending order(s); inventory reservations released.`);
            }
          })
          .catch((e) => console.error('[mobile] Pending reservation sweep failed:', e));
      };
      setTimeout(runSweep, 15_000);
      setInterval(runSweep, intervalMs);
    }
  } catch (error) {
    console.error('❌ Critical failure during startup:', error);
  }
}

start();
