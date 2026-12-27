import { editionRouter } from '../editionRouter.js';
/**
 * WP-21: Simple's Day Summary API (/api/shop/day). Other editions have per-counter shifts (Shifts & Day Close).
 * Opening, closing and after-close transfers are money saves: they carry an Idempotency-Key, so a retry after a lost
 * answer returns the first answer and never records a second day, close or transfer.
 */
import express from 'express';
import { readEdition } from '../../config/edition.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { idempotent } from '../../services/idempotency.js';
import { DayRefused, getDayService } from '../../services/dayService.js';

const router = editionRouter('shop/day');

router.use((_req, res, next) => (readEdition() === 'simple' ? next() : res.status(404).json({ error: 'Not found' })));

const actor = (req: any) => ({ id: String(req.userId ?? ''), role: String(req.userRole ?? ''), name: req.user?.name ?? req.user?.username ?? '' });
const fail = (res: express.Response, e: any) => {
  if (e instanceof DayRefused) return res.status(e.statusCode).json({ error: e.message, code: e.code, ...e.extra });
  if (e?.statusCode) return res.status(e.statusCode).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
  return res.status(500).json({ error: e?.message || 'Day Summary failed' });
};

router.get('/current', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    res.json(await getDayService().current(req.tenantId, actor(req)));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/summary', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    res.json(await getDayService().summary(req.tenantId, req.query.date as string | undefined));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/open', checkRole(['admin', 'pos_cashier']), idempotent('day.open'), async (req: any, res) => {
  try {
    res.status(201).json(await getDayService().open(req.tenantId, actor(req), req.body ?? {}));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/close', checkRole(['admin', 'pos_cashier']), idempotent('day.close'), async (req: any, res) => {
  try {
    res.json(await getDayService().close(req.tenantId, actor(req), req.body ?? {}));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/:dayId/z', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
  try {
    const z = await getDayService().z(req.tenantId, req.params.dayId);
    if (!z) return res.status(404).json({ error: 'This day has no Z-slip yet (it is not closed).', code: 'DAY_NOT_CLOSED' });
    res.json(z);
  } catch (e) {
    fail(res, e);
  }
});

router.post('/:dayId/print', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    res.json(await getDayService().recordPrint(req.tenantId, actor(req), req.params.dayId, req.body ?? {}));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/:dayId/backup', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  try {
    const r = await getDayService().runBackup(req.tenantId, actor(req), req.params.dayId);
    // The outcome is in the body (ok false + reason). Not a 5xx: the app would read that as "service unreachable".
    res.json(r);
  } catch (e) {
    fail(res, e);
  }
});

// A closed day is never reopened; a wrong count is corrected here (owner, reason, own journal; the Z stays).
router.post('/:dayId/count-correction', checkRole(['admin']), idempotent('day.count_correction'), async (req: any, res) => {
  try {
    res.status(201).json(await getDayService().correctCount(req.tenantId, actor(req), req.params.dayId, req.body ?? {}));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/transfers', checkRole(['admin']), idempotent('day.transfer'), async (req: any, res) => {
  try {
    res.status(201).json(await getDayService().transfer(req.tenantId, actor(req), req.body ?? {}));
  } catch (e) {
    fail(res, e);
  }
});

export default router;
