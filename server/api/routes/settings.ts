import { editionRouter } from '../editionRouter.js';
import express from 'express';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { readEdition } from '../../config/edition.js';
import { getSettingsService } from '../../services/settingsService.js';
import {
  APPROVAL_ENFORCEMENT,
  canLockSettingsSection,
  canViewSettingsSection,
  checkApprovalsUpdate,
  settingsSection,
} from '../../shared/settingsAccess.js';

/**
 * WP-10 Settings API, mounted at /api/shop/settings (before the legacy /settings/edit-lock routes).
 * Access follows shared/settingsAccess.ts, the same table the client uses for the Settings nav.
 */
const router = editionRouter('shop/settings');
const ANY_ROLE = checkRole(['admin', 'accountant', 'pos_cashier']);

// --- Approvals (owner decision Q2: shown, not enableable until enforced; default off) ---
router.get('/approvals', ANY_ROLE, async (req: any, res) => {
  try {
    const s = await getSettingsService().getShopSettings(req.tenantId);
    res.json({ approvals: s.approvals, enforcement: APPROVAL_ENFORCEMENT, updatedAt: s.updatedAt });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/approvals', checkRole(['admin']), async (req: any, res) => {
  try {
    const check = checkApprovalsUpdate(req.body?.approvals ?? req.body);
    if (!check.ok) {
      const notEnforced = !!check.enforcedBy;
      return res.status(notEnforced ? 409 : 400).json({
        error: check.error,
        code: notEnforced ? 'approval_not_enforced' : 'invalid_approvals',
        key: check.key,
        enforcedBy: check.enforcedBy,
      });
    }
    const s = await getSettingsService().updateShopSettings(req.tenantId, req.userId ?? null, { approvals: check.value });
    res.json({ approvals: s.approvals, enforcement: APPROVAL_ENFORCEMENT, updatedAt: s.updatedAt });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- General shop settings (currency; display only) ---
router.get('/general', ANY_ROLE, async (req: any, res) => {
  try {
    const s = await getSettingsService().getShopSettings(req.tenantId);
    // serverTimeZone: the pg driver turns DATE/TIMESTAMP values into instants in this process's zone, so
    // clients need it to show the stored calendar date (e.g. Excel export of bill and payment dates).
    res.json({ currency: s.currency, serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/general', checkRole(['admin']), async (req: any, res) => {
  try {
    const currency = typeof req.body?.currency === 'string' ? req.body.currency.trim().toUpperCase() : '';
    if (!/^[A-Z]{3}$/.test(currency)) {
      return res.status(400).json({ error: 'Currency must be a three-letter code such as PKR' });
    }
    const s = await getSettingsService().updateShopSettings(req.tenantId, req.userId ?? null, { currency });
    res.json({ currency: s.currency });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- Shop profile: tenant row + receipt header + currency, saved in one transaction ---
router.get('/profile', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getSettingsService().getProfile(req.tenantId));
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

router.put('/profile', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await getSettingsService().saveProfile(req.tenantId, req.userId ?? null, req.body));
  } catch (error: any) {
    // Nothing was written when this fails (single transaction); the client keeps the edits for a retry.
    res.status(error.statusCode || 500).json({ error: error.message, field: error.field, saved: false });
  }
});

// --- Per-section edit locks. Readers never lock (fixes a cashier blocking the owner). ---
router.get('/locks/:section', ANY_ROLE, async (req: any, res) => {
  try {
    const section = String(req.params.section);
    if (!settingsSection(section)) return res.status(404).json({ error: 'Unknown settings section' });
    if (!canViewSettingsSection(section, readEdition(), req.user?.role)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(await getSettingsService().getSectionLock(req.tenantId, section));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/locks/:section', ANY_ROLE, async (req: any, res) => {
  try {
    const section = String(req.params.section);
    if (!settingsSection(section)) return res.status(404).json({ error: 'Unknown settings section' });
    if (!canLockSettingsSection(section, readEdition(), req.user?.role)) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'Only a user who can change this section can take its edit lock.',
      });
    }
    const userId = req.userId;
    if (!userId) return res.status(400).json({ error: 'Missing user context' });
    const svc = getSettingsService();
    const action = req.body?.action;
    if (action === 'acquire') {
      const userName = (req.body?.userName as string | undefined)?.trim() || req.user?.username || null;
      const r = await svc.acquireSectionLock(req.tenantId, section, userId, userName);
      if (!r.acquired) {
        return res.status(409).json({
          error: 'Section is being edited by another user',
          message: `${r.lockedBy.userName} is editing this section.`,
          lockedBy: r.lockedBy,
        });
      }
      return res.json(r);
    }
    if (action === 'heartbeat') {
      const r = await svc.heartbeatSectionLock(req.tenantId, section, userId);
      if (!r.ok) return res.status(409).json({ error: 'Edit lock lost', code: 'lock_lost' });
      return res.json(r);
    }
    if (action === 'release') {
      await svc.releaseSectionLock(req.tenantId, section, userId);
      return res.json({ released: true });
    }
    res.status(400).json({ error: 'Invalid action. Use acquire, heartbeat, or release.' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
