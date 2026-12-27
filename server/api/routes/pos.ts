import { editionRouter } from '../editionRouter.js';
/**
 * WP-08: counter endpoints (/api/shop/pos): approvals for price changes and discounts above the limit, Quick PIN (set,
 * reset, switch cashier) and the users shown on the PIN pad.
 */
import express from 'express';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { hasFeature } from '../../config/edition.js';
import { CashDrawerRefused } from '../../services/cashDrawer.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { checkPin, grantApproval, quickPinEnabled, resetPin, setOwnPin } from '../../services/pos/posControls.js';

const router = editionRouter('shop/pos');
const fail = (res: express.Response, e: any) => {
  if (e instanceof CashDrawerRefused) return res.status(e.statusCode).json({ error: e.message, code: e.code, ...((e as any).reasons ? { reasons: (e as any).reasons } : {}) });
  return res.status(500).json({ error: e?.message || 'Failed' });
};

router.post('/approvals', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    res.status(201).json(await grantApproval(req.tenantId, req.body ?? {}, req.userId ?? null));
  } catch (e) {
    fail(res, e);
  }
});

/** Users on the PIN pad (active, with a PIN), and whether PIN switching is on. */
router.get('/pin-users', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const enabled = await quickPinEnabled(req.tenantId);
    const users = enabled
      ? await getDatabaseService().query(
          `SELECT id, name, role, pin_locked FROM users WHERE tenant_id = $1 AND is_active IS NOT FALSE AND pin_hash IS NOT NULL AND role IN ('admin', 'pos_cashier') ORDER BY name`,
          [req.tenantId]
        )
      : [];
    res.json({ enabled, users: users.map((u: any) => ({ id: u.id, name: u.name, role: u.role, locked: !!u.pin_locked })) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/pin', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    res.json(await setOwnPin(req.tenantId, req.userId, String(req.body?.pin ?? ''), String(req.body?.currentPassword ?? '')));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/pin-reset/:userId', checkRole(['admin']), async (req: any, res) => {
  try {
    res.json(await resetPin(req.tenantId, req.userId, req.params.userId));
  } catch (e) {
    fail(res, e);
  }
});

/** Ctrl+L: the next cashier enters their PIN; the current session ends and theirs starts (same counter rules). */
router.post('/pin-switch', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    if (!(await quickPinEnabled(req.tenantId))) throw new CashDrawerRefused('PIN_OFF', 'PIN switching is off. The owner can turn it on in Settings › POS & receipts.', 409);
    const user = await checkPin(req.tenantId, String(req.body?.userId ?? ''), String(req.body?.pin ?? ''));
    if (!['admin', 'pos_cashier'].includes(user.role)) throw new CashDrawerRefused('PIN_USER_INVALID', 'Only cashiers and the owner sell at the counter.', 403);
    const { getAuthService } = await import('../../services/offlineAuthService.js');
    const auth = getAuthService();
    if (req.userId && req.userId !== user.id) await auth.logout(req.userId, req.tenantId);
    const lan = hasFeature('lanPairing') ? { device: req.device ?? null } : undefined;
    res.json(await auth.switchUser(user, true, lan));
  } catch (e) {
    fail(res, e);
  }
});

/** "Require an open shift before selling" (Network / Cloud): per counter; `null` = the edition's default. */
router.get('/shift-requirement', checkRole(['admin', 'accountant', 'pos_cashier']), async (req: any, res) => {
  try {
    const { requiresShiftFor } = await import('../../services/pos/posControls.js');
    const rows = await getDatabaseService().query(`SELECT id, name, requires_shift FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY name`, [req.tenantId]);
    res.json({ terminals: rows.map((t: any) => ({ id: t.id, name: t.name, setting: t.requires_shift ?? null, effective: requiresShiftFor(t.requires_shift) })) });
  } catch (e) {
    fail(res, e);
  }
});

router.put('/shift-requirement', checkRole(['admin']), async (req: any, res) => {
  try {
    const v = req.body?.required;
    if (!(v === true || v === false || v === null)) throw new CashDrawerRefused('SETTING_INVALID', 'required must be true, false or null (edition default).', 400);
    const ids: string[] | null = Array.isArray(req.body?.terminalIds) ? req.body.terminalIds.map(String) : null;
    await getDatabaseService().query(
      `UPDATE shop_terminals SET requires_shift = $2 WHERE tenant_id = $1${ids ? ' AND id = ANY($3)' : ''}`,
      ids ? [req.tenantId, v, ids] : [req.tenantId, v]
    );
    const { writeAudit } = await import('../../services/corrections/audit.js');
    await writeAudit(getDatabaseService(), req.tenantId, { entity: 'settings', entityId: 'shift_requirement', action: 'shift_requirement_changed', actor: { id: req.userId, name: '', role: 'admin' }, after: { required: v, terminals: ids ?? 'all' } });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
