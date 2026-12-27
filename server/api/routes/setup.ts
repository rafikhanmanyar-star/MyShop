import { editionRouter } from '../editionRouter.js';
import express from 'express';
import { getDatabaseService } from '../../services/databaseService.js';
import { EDITION, MODE, isCloud } from '../../config/edition.js';
import { AlreadyProvisionedError, SetupValidationError, getSetupService } from '../../services/setupService.js';

/**
 * Public first-run status (implementation brief §2.2 / WP-04).
 * The client reads `edition` from here at boot. Cloud answers statically and never exposes
 * tenant data; offline editions report whether the single hidden tenant exists yet.
 */
const router = editionRouter('setup');

router.get('/status', async (_req, res) => {
  if (isCloud()) {
    res.json({ provisioned: true, edition: EDITION, mode: MODE, shopName: null });
    return;
  }
  try {
    const rows = await getDatabaseService().query<{ name: string | null; company_name: string | null }>(
      'SELECT name, company_name FROM tenants ORDER BY created_at ASC LIMIT 1'
    );
    const tenant = rows[0];
    res.json({
      provisioned: !!tenant,
      ...(_req.app.locals.hybridOrders ? { hybridOrders: true } : {}),
      edition: EDITION,
      mode: MODE,
      shopName: tenant ? tenant.company_name || tenant.name : null,
    });
  } catch (error: any) {
    res.status(503).json({ error: 'Database unavailable', edition: EDITION, mode: MODE });
  }
});

/**
 * WP-04 first-run shop setup: Simple and the Network Main PC only (Cloud shops are created by the platform: 404).
 * Allowed once, while no shop exists (409 afterwards). A Network counter has no shop of its own (404).
 */
router.post('/initialize', async (req, res) => {
  if (isCloud() || MODE === 'network-terminal') {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    const r = await getSetupService().initialize(req.body);
    res.status(201).json({ provisioned: true, shopName: r.shopName, username: r.username, edition: EDITION, mode: MODE });
  } catch (error: any) {
    if (error instanceof SetupValidationError) {
      res.status(400).json({ error: error.message, field: error.field });
    } else if (error instanceof AlreadyProvisionedError) {
      res.status(409).json({ error: error.message, code: 'ALREADY_PROVISIONED' });
    } else {
      console.error('[setup] initialize failed:', error?.message || error);
      res.status(500).json({ error: 'The shop could not be set up. Nothing was saved; try again.' });
    }
  }
});

export default router;
